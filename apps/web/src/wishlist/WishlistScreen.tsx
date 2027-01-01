import {
  exportFileBase,
  type WishlistListResponse,
  type WishlistSummary,
  wishlistListResponseSchema,
  wishlistResponseSchema,
} from "@mtg-tool/shared";
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ApiError, parseWire, readApiJson, readApiText, writeApiJson } from "../api/client.js";
import { BinderDialog } from "../collection/binder-dialog.js";
import { collectionPublicationChangedEvent } from "../collection/collection-publication-signal.js";
import { saveCsvDownload } from "../collection/collection-export-download.js";
import { DeckBoxMenu } from "../decks/deck-box-menu.js";
import type { DecksScreenProps } from "../decks/deck-screen-types.js";
import { useDeckOpenScroll } from "../decks/decks-screen.js";
import { raceCloseSaves } from "../decks/use-deck-session.js";
import { wishlistHash } from "../navigation.js";
import { ContextMenu } from "../shared/context-menu.js";
import { Icon } from "../shared/icons.js";
import { SheetActions, SheetDialog } from "../shared/sheet.js";
import { onDesktopCloseRequest } from "../shared/window-controls.js";
import { wishlistCards, wishlistValue } from "./wishlist-model.js";
import { WishlistPage } from "./wishlist-page.js";
import { WishlistSession, wishlistUrl } from "./wishlist-session.js";
import "./wishlist.css";

const noop = () => undefined;
const defaultColor = "#9E9E9E";

type Menu = {
  list: WishlistSummary;
  x: number;
  y: number;
  anchor?: { top: number; right: number; bottom: number };
  focusLast?: boolean;
};

function WishlistBoxes({
  lists,
  newButton,
  menuId,
  onOpen,
  onMenu,
}: {
  lists: WishlistListResponse["wishlists"];
  newButton: React.ReactNode;
  menuId: string | undefined;
  onOpen: (wishlistId: string) => void;
  onMenu: (opener: HTMLElement, menu: Menu) => void;
}) {
  const [missingCovers, setMissingCovers] = useState<ReadonlySet<string>>(new Set());
  if (!lists.length)
    return (
      <section className="empty-state">
        <h2>No wishlists yet</h2>
        <p>Keep the cards you still want in a wishlist, with the printing, number of copies and a note.</p>
        {newButton}
      </section>
    );
  return (
    <div className="deck-library">
      <h2 className="deck-visually-hidden">Your wishlists</h2>
      <ul className="deck-grid">
        {lists.map((list) => {
          const art = list.coverImage ?? list.fallbackImage;
          return (
            <li className="deck-library-item" key={list.wishlistId}>
              <div className="deck-tile-wrap">
                <button
                  type="button"
                  className="deck-tile"
                  data-wishlist-id={list.wishlistId}
                  style={list.accentColor ? { backgroundColor: list.accentColor } : undefined}
                  onClick={() => onOpen(list.wishlistId)}
                  onContextMenu={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    event.currentTarget.focus({ preventScroll: true });
                    onMenu(event.currentTarget, { list, x: event.clientX, y: event.clientY });
                  }}
                  onKeyDown={(event) => {
                    if (event.key !== "ContextMenu" && !(event.key === "F10" && event.shiftKey)) return;
                    event.preventDefault();
                    const rect = event.currentTarget.getBoundingClientRect();
                    const inset = 12 * (event.currentTarget.currentCSSZoom ?? 1);
                    onMenu(event.currentTarget, { list, x: rect.left + inset, y: rect.top + inset });
                  }}
                >
                  {art && !missingCovers.has(art) && (
                    <img
                      className="deck-tile-art"
                      src={art}
                      alt=""
                      draggable={false}
                      onError={() => setMissingCovers((current) => new Set(current).add(art))}
                    />
                  )}
                  <span className="deck-tile-copy">
                    <strong>
                      <span className="deck-tile-title">{list.name}</span>
                    </strong>
                    <span className="deck-tile-meta">
                      {wishlistCards(list)} · {wishlistValue(list)}
                    </span>
                  </span>
                </button>
                <DeckBoxMenu
                  title={list.name}
                  menuId={`wishlist-menu-${list.wishlistId}`}
                  expanded={menuId === list.wishlistId}
                  onOpen={(trigger, focusLast) => {
                    const { top, right, bottom } = trigger.getBoundingClientRect();
                    onMenu(trigger, { list, x: right, y: bottom, anchor: { top, right, bottom }, focusLast });
                  }}
                />
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/** The Wishlist tab: every wishlist as a box, or the open one laid out as a deck page. */
export function WishlistScreen({
  writeToken,
  active = true,
  wishlistId,
  catalogRequired = false,
  onSaved = noop,
  onOpenCard,
}: {
  writeToken: string;
  active?: boolean;
  wishlistId?: string;
  /** First run: a wishlist needs the card database. */
  catalogRequired?: boolean;
  onSaved?: () => void;
  /** Opens a card's details over the open wishlist. */
  onOpenCard?: DecksScreenProps["onOpenCard"];
}) {
  const [boxes, setBoxes] = useState<WishlistListResponse | null>(null);
  const [readError, setReadError] = useState("");
  const [message, setMessage] = useState("");
  const [menu, setMenu] = useState<Menu | null>(null);
  const [editing, setEditing] = useState<WishlistSummary | "new" | null>(null);
  const [deleting, setDeleting] = useState<WishlistSummary | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState("");
  const [, notice] = useState(0);
  const menuOpener = useRef<HTMLElement | null>(null);
  const boxesRead = useRef(0);
  /** The box to come back to, and how far the boxes were scrolled when it was opened. */
  const returnTo = useRef<{ wishlistId: string; scroll: number } | null>(null);
  const sessions = useRef(new Map<string, WishlistSession>());
  const shell = useRef({ writeToken, onSaved });
  shell.current = { writeToken, onSaved };

  const sessionFor = (id: string) => {
    const kept = sessions.current.get(id);
    if (kept) return kept;
    const session = new WishlistSession(id, {
      writeToken: () => shell.current.writeToken,
      onSaved: () => shell.current.onSaved(),
    });
    // A note that fails after its page was left still needs a notice here.
    session.subscribe(() => notice((count) => count + 1));
    sessions.current.set(id, session);
    return session;
  };
  const open = wishlistId ? sessionFor(wishlistId) : undefined;
  useDeckOpenScroll(wishlistId);

  const loadBoxes = useCallback(async () => {
    const turn = ++boxesRead.current;
    try {
      const body = parseWire(wishlistListResponseSchema, await readApiJson("/api/wishlists"));
      if (turn === boxesRead.current) {
        setBoxes(body);
        setReadError("");
      }
      return body;
    } catch (error) {
      if (turn === boxesRead.current) setReadError((error as Error).message);
      throw error;
    }
  }, []);
  useEffect(() => {
    if (!active) return;
    if (!wishlistId) return void loadBoxes().catch(noop);
    const session = sessions.current.get(wishlistId)!;
    void session.load();
    return () => void session.flush();
  }, [active, wishlistId, loadBoxes]);

  useEffect(() => {
    if (!active) return;
    const reread = () => {
      if (!wishlistId) void loadBoxes().catch(noop);
      else void sessions.current.get(wishlistId)?.load();
    };
    window.addEventListener(collectionPublicationChangedEvent, reread);
    return () => window.removeEventListener(collectionPublicationChangedEvent, reread);
  }, [active, wishlistId, loadBoxes]);

  useEffect(() => {
    if (!active) returnTo.current = null;
    if (!active || wishlistId || !boxes || !returnTo.current) return;
    const { wishlistId: left, scroll } = returnTo.current;
    returnTo.current = null;
    window.scrollTo({ top: scroll, behavior: "instant" });
    const find = (selector: string) => document.querySelector<HTMLElement>(`.wishlist-screen ${selector}`);
    const box = find(`[data-wishlist-id="${left}"]`) ?? find("[data-wishlist-id]") ?? find(".deck-create-trigger");
    box?.focus({ preventScroll: true });
  }, [active, wishlistId, boxes]);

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
    // Desktop Close and Quit skip beforeunload, so they ask here as they ask the deck page.
    const stop = onDesktopCloseRequest(async () => {
      if ((await raceCloseSaves(all(), flush())) === true) return true;
      setMessage("The window stayed open because wishlist changes are not saved yet.");
      return "unsaved";
    }, "wishlist");
    return () => {
      window.removeEventListener("beforeunload", beforeUnload);
      stop();
    };
  }, []);

  const openList = (id: string) => {
    returnTo.current = { wishlistId: id, scroll: window.scrollY };
    window.location.hash = wishlistHash(id);
  };
  const openMenu = (opener: HTMLElement, next: Menu) => {
    menuOpener.current = opener;
    // Edit and Delete go through the list's own session, which may hold it from an earlier visit.
    if (!open) void sessionFor(next.list.wishlistId).load();
    // The dots close the menu they opened.
    setMenu((current) => (next.anchor && current?.list.wishlistId === next.list.wishlistId ? null : next));
  };
  const closeMenu = (restoreFocus = true) => {
    if (restoreFocus) menuOpener.current?.focus({ preventScroll: true });
    setMenu(null);
  };
  const exportList = async (list: WishlistSummary, format: "txt" | "csv") => {
    try {
      const text = await readApiText(`${wishlistUrl(list.wishlistId)}/export?format=${format}`);
      saveCsvDownload(
        new Blob([text], { type: format === "csv" ? "text/csv;charset=utf-8" : "text/plain;charset=utf-8" }),
        `${exportFileBase(list.name, "wishlist")}.${format}`,
      );
    } catch (error) {
      setMessage(`The wishlist was not exported. ${(error as Error).message}`);
    }
  };
  const create = async (details: Pick<WishlistSummary, "name" | "accentColor" | "coverImage">) => {
    const post = async (from: WishlistListResponse) =>
      parseWire(
        wishlistResponseSchema,
        await writeApiJson("/api/wishlists", {
          method: "POST",
          writeToken,
          body: { ...details, expectedCatalogReview: from.catalogReview },
        }),
      );
    const created = await post(boxes ?? (await loadBoxes())).catch(async (error) => {
      // Another save, such as a deck's, moved the store since the boxes were read; nothing was created yet.
      if (!(error instanceof ApiError) || error.status !== 409) throw error;
      return post(await loadBoxes());
    });
    onSaved();
    setEditing(null);
    setBoxes(
      (current) => current && { ...current, wishlists: [...current.wishlists, { ...created, fallbackImage: null }] },
    );
    openList(created.wishlistId);
  };
  const saveDetails = async (
    list: WishlistSummary,
    details: Pick<WishlistSummary, "name" | "accentColor" | "coverImage">,
  ) => {
    const problem = await sessionFor(list.wishlistId).editDetails(details);
    if (problem) throw new Error(problem);
    setEditing(null);
    if (!wishlistId) void loadBoxes().catch(noop);
  };
  const confirmDelete = async (list: WishlistSummary) => {
    setDeleteBusy(true);
    setDeleteError("");
    const problem = await sessionFor(list.wishlistId).deleteList();
    setDeleteBusy(false);
    if (problem) return setDeleteError(problem);
    setDeleting(null);
    const at = boxes?.wishlists.findIndex((other) => other.wishlistId === list.wishlistId) ?? -1;
    const next = boxes?.wishlists[at + 1] ?? boxes?.wishlists[at - 1];
    returnTo.current = {
      wishlistId: next?.wishlistId ?? "",
      scroll: wishlistId ? (returnTo.current?.scroll ?? 0) : window.scrollY,
    };
    setBoxes((current) =>
      current
        ? { ...current, wishlists: current.wishlists.filter((other) => other.wishlistId !== list.wishlistId) }
        : current,
    );
    if (wishlistId) window.location.hash = "#wishlist";
    else void loadBoxes().catch(noop);
  };

  const newButton = (
    <button
      type="button"
      className="primary-button deck-create-trigger"
      title={catalogRequired ? "Download card data first" : undefined}
      disabled={catalogRequired}
      onClick={() => setEditing("new")}
    >
      <Icon name="plus" className="ui-icon--label" /> New wishlist
    </button>
  );
  const left = [...sessions.current.values()].find(
    (session) =>
      (session !== open || !active) && Object.values(session.state.drafts).some((draft) => draft.state === "failed"),
  );
  const leftName =
    left && (left.state.list ?? boxes?.wishlists.find((list) => list.wishlistId === left.wishlistId))?.name;
  return (
    <>
      {open ? (
        <WishlistPage
          key={open.wishlistId}
          session={open}
          summary={boxes?.wishlists.find((list) => list.wishlistId === open.wishlistId)}
          onBack={() => {
            returnTo.current ??= { wishlistId: open.wishlistId, scroll: 0 };
            window.location.hash = "#wishlist";
          }}
          onMenu={(list, trigger) => {
            const { top, right, bottom } = trigger.getBoundingClientRect();
            openMenu(trigger, { list, x: right, y: bottom, anchor: { top, right, bottom } });
          }}
          onMessage={setMessage}
          onOpenCard={onOpenCard}
        />
      ) : (
        <section className="decks-screen wishlist-screen">
          <h1 id="wishlist-title" className="visually-hidden">
            Wishlist
          </h1>
          {boxes && boxes.wishlists.length > 0 && (
            <div className="deck-library-header">
              <div className="decks-actions">{newButton}</div>
            </div>
          )}
          {!boxes && !readError && <p role="status">Loading wishlists…</p>}
          {readError && (
            <section className="empty-state">
              <h2>Wishlists are unavailable</h2>
              <p>{readError}</p>
              <button type="button" className="secondary-button" onClick={() => void loadBoxes().catch(noop)}>
                Try again
              </button>
            </section>
          )}
          {boxes && (
            <WishlistBoxes
              lists={boxes.wishlists}
              newButton={newButton}
              menuId={menu?.list.wishlistId}
              onOpen={openList}
              onMenu={openMenu}
            />
          )}
        </section>
      )}
      {menu && (
        <ContextMenu
          id={`wishlist-menu-${menu.list.wishlistId}`}
          label={`${menu.list.name} actions`}
          x={menu.x}
          y={menu.y}
          anchor={menu.anchor}
          focusLast={menu.focusLast}
          opener={menuOpener.current}
          actions={[
            ...(open ? [] : [{ label: "Open", onSelect: () => openList(menu.list.wishlistId) }]),
            { label: "Edit", onSelect: () => setEditing(menu.list) },
            {
              label: "Export text",
              disabled: menu.list.copies === 0,
              onSelect: () => void exportList(menu.list, "txt"),
            },
            {
              label: "Export CSV",
              disabled: menu.list.copies === 0,
              onSelect: () => void exportList(menu.list, "csv"),
            },
            {
              label: "Delete",
              danger: true,
              onSelect: () => {
                setDeleteError("");
                setDeleting(menu.list);
              },
            },
          ]}
          onClose={closeMenu}
        />
      )}
      {editing && (
        <BinderDialog
          writeToken={writeToken}
          editing={
            editing === "new"
              ? undefined
              : {
                  collectionId: editing.wishlistId,
                  displayName: editing.name,
                  accentColor: editing.accentColor,
                  coverImage: editing.coverImage,
                }
          }
          onCancel={() => setEditing(null)}
          onSaved={noop}
          wishlist={{
            defaultColor,
            onSubmit: ({ displayName, accentColor, coverImage }) => {
              const details = { name: displayName, accentColor, coverImage };
              return editing === "new" ? create(details) : saveDetails(editing, details);
            },
          }}
        />
      )}
      {deleting && (
        <SheetDialog title={`Delete “${deleting.name}”?`} busy={deleteBusy} onClose={() => setDeleting(null)}>
          <p>This removes the wishlist and its {wishlistCards(deleting)}.</p>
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
              {deleteBusy ? "Deleting…" : "Delete wishlist"}
            </button>
          </SheetActions>
        </SheetDialog>
      )}
      {left
        ? // This screen is hidden on other tabs, so the notice lives on the page.
          createPortal(
            <div className="deck-message" role="alert">
              <span>A note in “{leftName ?? "a wishlist"}” is not saved. Its text is kept; open it to try again.</span>
              <button type="button" onClick={() => openList(left.wishlistId)}>
                Open wishlist
              </button>
              <button
                type="button"
                onClick={() => {
                  for (const [itemId, draft] of Object.entries(left.state.drafts))
                    if (draft.state === "failed") left.dropNote(itemId);
                }}
              >
                Discard note
              </button>
            </div>,
            document.body,
          )
        : message &&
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
