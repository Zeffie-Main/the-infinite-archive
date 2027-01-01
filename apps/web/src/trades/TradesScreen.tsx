import { tradeListResponseSchema, tradeSchema, type TradeSummary } from "@mtg-tool/shared";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { parseWire, readApiJson, writeApiJson } from "../api/client.js";
import { DeckBoxMenu } from "../decks/deck-box-menu.js";
import { useDeckOpenScroll } from "../decks/decks-screen.js";
import { raceCloseSaves } from "../decks/use-deck-session.js";
import { formatDateTime } from "../shared/formatting.js";
import { ContextMenu } from "../shared/context-menu.js";
import { Icon } from "../shared/icons.js";
import { SheetActions, SheetDialog } from "../shared/sheet.js";
import { onDesktopCloseRequest } from "../shared/window-controls.js";
import { tradesHash, tradeHash } from "../navigation.js";
import { tradeCountsText, tradeNameProblem } from "./trade-model.js";
import { TradePage } from "./trade-page.js";
import { TradeSession, tradeDeletedMessage } from "./trade-session.js";
import "./trades.css";

const noop = () => undefined;
const subscribeNothing = () => noop;

type Menu = {
  trade: TradeSummary;
  x: number;
  y: number;
  anchor?: { top: number; right: number; bottom: number };
  focusLast?: boolean;
};

/** The Trades tab: the saved-trade list, or one open trade saved by itself. */
export function TradesScreen({
  writeToken,
  active = true,
  tradeId,
  catalogRequired = false,
  onSaved = noop,
}: {
  writeToken: string;
  active?: boolean;
  tradeId?: string;
  catalogRequired?: boolean;
  onSaved?: () => void;
}) {
  const [trades, setTrades] = useState<TradeSummary[] | null>(null);
  const [readError, setReadError] = useState("");
  const [message, setMessage] = useState("");
  const [menu, setMenu] = useState<Menu | null>(null);
  const [editing, setEditing] = useState<TradeSummary | null>(null);
  const [nameDraft, setNameDraft] = useState("");
  const [nameError, setNameError] = useState("");
  const [renameBusy, setRenameBusy] = useState(false);
  const [deleting, setDeleting] = useState<TradeSummary | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState("");
  const [creating, setCreating] = useState(false);
  const menuOpener = useRef<HTMLElement | null>(null);
  const tradesRead = useRef(0);
  const returnTo = useRef<{ tradeId: string; scroll: number } | null>(null);
  const sessions = useRef(new Map<string, TradeSession>());
  const shell = useRef({ writeToken, onSaved });
  shell.current = { writeToken, onSaved };

  const sessionFor = (id: string) => {
    const kept = sessions.current.get(id);
    if (kept) return kept;
    const session = new TradeSession(id, {
      writeToken: () => shell.current.writeToken,
      onSaved: () => shell.current.onSaved(),
    });
    sessions.current.set(id, session);
    return session;
  };
  const open = tradeId ? sessionFor(tradeId) : undefined;
  const openState = useSyncExternalStore(open?.subscribe ?? subscribeNothing, () => open?.getState() ?? null);
  useDeckOpenScroll(tradeId);

  const loadTrades = useCallback(async () => {
    const turn = ++tradesRead.current;
    try {
      const body = parseWire(tradeListResponseSchema, await readApiJson("/api/trades"));
      if (turn === tradesRead.current) {
        setTrades(body.trades);
        setReadError("");
      }
      return body;
    } catch (error) {
      if (turn === tradesRead.current) setReadError((error as Error).message);
      throw error;
    }
  }, []);

  useEffect(() => {
    if (!active) return;
    if (!tradeId) {
      // The trade just left may still be saving; the list is read after it so it shows that change.
      void Promise.all([...sessions.current.values()].map((session) => session.flush()))
        .then(loadTrades)
        .catch(noop);
      return;
    }
    const session = sessions.current.get(tradeId);
    if (!session) return;
    void session.load();
    return () => void session.flush();
  }, [active, tradeId, loadTrades]);

  useEffect(() => {
    if (!active || !tradeId || openState?.unavailable !== "deleted") return;
    setMessage(tradeDeletedMessage);
    returnTo.current = { tradeId: "", scroll: 0 };
    window.location.hash = tradesHash();
  }, [active, tradeId, openState?.unavailable]);

  useEffect(() => {
    if (!active) returnTo.current = null;
    if (!active || tradeId || !trades || !returnTo.current) return;
    const { tradeId: left, scroll } = returnTo.current;
    returnTo.current = null;
    window.scrollTo({ top: scroll, behavior: "instant" });
    const find = (selector: string) => document.querySelector<HTMLElement>(`.trades-screen ${selector}`);
    const row =
      (left ? find(`[data-trade-id="${left}"]`) : null) ?? find("[data-trade-id]") ?? find(".deck-create-trigger");
    row?.focus({ preventScroll: true });
  }, [active, tradeId, trades]);

  useEffect(() => {
    const all = () => [...sessions.current.values()];
    const flush = () => Promise.all(all().map((session) => session.flush()));
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (!all().some((session) => session.unsaved)) return;
      void flush();
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", beforeUnload);
    const stop = onDesktopCloseRequest(async () => {
      if ((await raceCloseSaves(all(), flush())) === true) return true;
      setMessage("The window stayed open because trade changes are not saved yet.");
      return "unsaved";
    }, "trades");
    return () => {
      window.removeEventListener("beforeunload", beforeUnload);
      stop();
    };
  }, []);

  const openTrade = (id: string, scroll = window.scrollY) => {
    returnTo.current = { tradeId: id, scroll };
    window.location.hash = tradeHash(id);
  };
  const openMenu = (opener: HTMLElement, next: Menu) => {
    menuOpener.current = opener;
    setMenu((current) => (next.anchor && current?.trade.id === next.trade.id ? null : next));
  };
  const closeMenu = (restoreFocus = true) => {
    if (restoreFocus) menuOpener.current?.focus({ preventScroll: true });
    setMenu(null);
  };
  const createTrade = async () => {
    if (creating || catalogRequired) return;
    setCreating(true);
    setMessage("");
    try {
      const created = parseWire(
        tradeSchema,
        await writeApiJson("/api/trades", { method: "POST", writeToken, body: {} }),
      );
      onSaved();
      setTrades((current) =>
        current
          ? [
              {
                ...created,
                giveCount: 0,
                getCount: 0,
              },
              ...current,
            ]
          : current,
      );
      openTrade(created.id, 0);
    } catch (error) {
      setMessage(`The trade was not created. ${(error as Error).message}`);
    } finally {
      setCreating(false);
    }
  };
  const openRename = (trade: TradeSummary) => {
    setNameDraft(trade.name);
    setNameError("");
    setEditing(trade);
  };
  const submitRename = async () => {
    if (!editing || renameBusy) return;
    const problem = tradeNameProblem(nameDraft);
    if (problem) return setNameError(problem);
    setNameError("");
    setRenameBusy(true);
    const result = await sessionFor(editing.id).rename(nameDraft.trim().normalize("NFC"));
    setRenameBusy(false);
    if (result) return setNameError(result);
    const renamedId = editing.id;
    setEditing(null);
    returnTo.current = { tradeId: renamedId, scroll: window.scrollY };
    await loadTrades().catch(noop);
  };
  const confirmDelete = async (trade: TradeSummary) => {
    setDeleteBusy(true);
    setDeleteError("");
    const problem = await sessionFor(trade.id).deleteTrade();
    setDeleteBusy(false);
    if (problem) return setDeleteError(problem);
    setDeleting(null);
    const at = trades?.findIndex((other) => other.id === trade.id) ?? -1;
    const next = trades?.[at + 1] ?? trades?.[at - 1];
    returnTo.current = { tradeId: next?.id ?? "", scroll: window.scrollY };
    setTrades((current) => (current ? current.filter((other) => other.id !== trade.id) : current));
    if (tradeId) window.location.hash = tradesHash();
  };

  const newButton = (
    <button
      type="button"
      className="primary-button deck-create-trigger"
      title={catalogRequired ? "Download card data first" : undefined}
      disabled={catalogRequired || creating}
      onClick={() => void createTrade()}
    >
      <Icon name="plus" className="ui-icon--label" /> New trade
    </button>
  );

  return (
    <>
      {open ? (
        <TradePage
          key={open.tradeId}
          session={open}
          onBack={() => {
            returnTo.current ??= { tradeId: open.tradeId, scroll: 0 };
            window.location.hash = tradesHash();
          }}
          onDeleted={() => {
            returnTo.current = { tradeId: "", scroll: 0 };
            setTrades((current) => (current ? current.filter((trade) => trade.id !== open.tradeId) : current));
            window.location.hash = tradesHash();
          }}
        />
      ) : (
        <section className="decks-screen trades-screen">
          <div className="trades-list-head">
            <h1>Trades</h1>
            {trades && trades.length > 0 && <div className="decks-actions">{newButton}</div>}
          </div>
          {!trades && !readError && <p role="status">Loading trades…</p>}
          {readError && (
            <section className="empty-state">
              <h2>Trades are unavailable</h2>
              <p>{readError}</p>
              <button type="button" className="secondary-button" onClick={() => void loadTrades().catch(noop)}>
                Try again
              </button>
            </section>
          )}
          {trades && trades.length === 0 && (
            <section className="empty-state">
              <h2>No trades yet</h2>
              <p>Compare what you give with what you get. A trade never changes your binders.</p>
              {newButton}
            </section>
          )}
          {trades && trades.length > 0 && (
            <ul className="trade-list">
              {trades.map((trade) => (
                <li key={trade.id} className="trade-list-item">
                  <div className="trade-list-row-wrap">
                    <button
                      type="button"
                      className="trade-list-row"
                      data-trade-id={trade.id}
                      onClick={() => openTrade(trade.id)}
                      onContextMenu={(event) => {
                        event.preventDefault();
                        event.stopPropagation();
                        event.currentTarget.focus({ preventScroll: true });
                        openMenu(event.currentTarget, { trade, x: event.clientX, y: event.clientY });
                      }}
                      onKeyDown={(event) => {
                        if (event.key !== "ContextMenu" && !(event.key === "F10" && event.shiftKey)) return;
                        event.preventDefault();
                        const rect = event.currentTarget.getBoundingClientRect();
                        const inset = 12 * (event.currentTarget.currentCSSZoom ?? 1);
                        openMenu(event.currentTarget, { trade, x: rect.left + inset, y: rect.top + inset });
                      }}
                    >
                      <span className="trade-list-name">{trade.name}</span>
                      <span className="trade-list-meta">{formatDateTime(trade.updatedAt)}</span>
                      <span className="trade-list-counts">{tradeCountsText(trade.giveCount, trade.getCount)}</span>
                    </button>
                    <DeckBoxMenu
                      title={trade.name}
                      menuId={`trade-menu-${trade.id}`}
                      expanded={menu?.trade.id === trade.id}
                      onSurface
                      onOpen={(trigger, focusLast) => {
                        const { top, right, bottom } = trigger.getBoundingClientRect();
                        openMenu(trigger, {
                          trade,
                          x: right,
                          y: bottom,
                          anchor: { top, right, bottom },
                          focusLast,
                        });
                      }}
                    />
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
      {menu && (
        <ContextMenu
          id={`trade-menu-${menu.trade.id}`}
          label={`${menu.trade.name} actions`}
          x={menu.x}
          y={menu.y}
          anchor={menu.anchor}
          focusLast={menu.focusLast}
          opener={menuOpener.current}
          actions={[
            { label: "Rename", onSelect: () => openRename(menu.trade) },
            {
              label: "Delete",
              danger: true,
              onSelect: () => {
                setDeleteError("");
                setDeleting(menu.trade);
              },
            },
          ]}
          onClose={closeMenu}
        />
      )}
      {editing && (
        <SheetDialog
          title="Rename trade"
          busy={renameBusy}
          onClose={() => {
            if (!renameBusy) setEditing(null);
          }}
        >
          <label className="sheet-field">
            Name
            <input
              type="text"
              maxLength={100}
              value={nameDraft}
              disabled={renameBusy}
              aria-invalid={Boolean(nameError)}
              aria-describedby={nameError ? "trade-rename-error" : undefined}
              onChange={(event) => {
                setNameDraft(event.currentTarget.value);
                if (nameError) setNameError("");
              }}
              onKeyDown={(event) => {
                if (event.key !== "Enter") return;
                event.preventDefault();
                void submitRename();
              }}
            />
          </label>
          {nameError && (
            <p id="trade-rename-error" className="sheet-error" role="alert">
              {nameError}
            </p>
          )}
          <SheetActions>
            <button type="button" className="sheet-text-button" disabled={renameBusy} onClick={() => setEditing(null)}>
              Cancel
            </button>
            <button type="button" className="sheet-primary" disabled={renameBusy} onClick={() => void submitRename()}>
              {renameBusy ? "Saving…" : "Save"}
            </button>
          </SheetActions>
        </SheetDialog>
      )}
      {deleting && (
        <SheetDialog title="Delete trade?" subtitle={deleting.name} busy={deleteBusy} onClose={() => setDeleting(null)}>
          <p>This removes the saved trade and its cards.</p>
          {deleteError && <p role="alert">{deleteError}</p>}
          <SheetActions>
            <button type="button" className="sheet-text-button" disabled={deleteBusy} onClick={() => setDeleting(null)}>
              Cancel
            </button>
            <button
              type="button"
              className="sheet-danger"
              disabled={deleteBusy}
              onClick={() => void confirmDelete(deleting)}
            >
              {deleteBusy ? "Deleting…" : "Delete"}
            </button>
          </SheetActions>
        </SheetDialog>
      )}
      {message &&
        createPortal(
          <div className="deck-message" role="alert">
            <span>{message}</span>
            <button type="button" onClick={() => setMessage("")}>
              Dismiss
            </button>
          </div>,
          document.body,
        )}
    </>
  );
}
