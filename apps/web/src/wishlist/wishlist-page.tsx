import {
  type DeckEntry,
  type WishlistItem,
  type WishlistResponse,
  type WishlistSummary,
  wishlistDeckEntry,
} from "@mtg-tool/shared";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { notifyCollectionPublicationChanged } from "../collection/collection-publication-signal.js";
import type { CardListEdits } from "../decks/deck-entry-rows.js";
import { DeckCardList } from "../decks/deck-card-list.js";
import { DeckBarName, publishDeckBar } from "../decks/deck-compact-bar.js";
import { DeckConstructionSearch } from "../decks/deck-construction-search.js";
import { DeckContextMenu } from "../decks/deck-context-menu.js";
import type { DecksScreenProps } from "../decks/deck-screen-types.js";
import { useDialogFocusTrap } from "../decks/dialog-focus.js";
import { PrintingPicker } from "../decks/printing-picker.js";
import { useDeckHoverPreview } from "../decks/use-deck-hover-preview.js";
import { Icon } from "../shared/icons.js";
import { SheetActions, SheetDialog } from "../shared/sheet.js";
import { WishlistGotItDialog } from "./got-it-dialog.js";
import { printingSummary, wishlistCards, wishlistValue } from "./wishlist-model.js";
import type { NoteDraft, WishlistSession } from "./wishlist-session.js";

const rowOf = (itemId: string) => document.querySelector<HTMLElement>(`.wishlist-page [data-entry-id="${itemId}"]`);
const noteMaximum = 500;

/** Printing, owned copies, note and Remove, under the card's own line in the list. */
function WishlistDetails({
  item,
  labels,
  owned,
  draft,
  session,
  onPrinting,
  onGotIt,
  onRemove,
}: {
  item: WishlistItem;
  labels: WishlistResponse["printingLabels"];
  owned: number;
  draft: NoteDraft | undefined;
  session: WishlistSession;
  onPrinting: () => void;
  onGotIt: () => void;
  onRemove: () => void;
}) {
  const failed = draft?.state === "failed";
  return (
    <div className="wishlist-details">
      <button type="button" className="wishlist-text-button" title="Change printing" onClick={onPrinting}>
        <span className="visually-hidden">Change printing of {item.name}: </span>
        {printingSummary(item, labels)}
      </button>
      <span className="wishlist-owned">You own {owned.toLocaleString("en-US")}</span>
      <textarea
        className="wishlist-note"
        rows={1}
        maxLength={noteMaximum}
        aria-label={`Note for ${item.name}`}
        aria-invalid={failed || undefined}
        aria-describedby={failed ? `wishlist-note-${item.itemId}` : undefined}
        placeholder="Add a note"
        value={draft?.text ?? item.note}
        onChange={(event) => session.typeNote(item, event.currentTarget.value)}
        onBlur={() => {
          if (draft?.state === "typing") void session.saveNote(item.itemId);
        }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === "Enter" && !event.shiftKey) {
            event.preventDefault();
            void session.saveNote(item.itemId);
          } else if (event.key === "Escape" && draft) {
            event.stopPropagation();
            session.dropNote(item.itemId);
          }
        }}
      />
      {failed && (
        <span id={`wishlist-note-${item.itemId}`} className="wishlist-note-failed">
          Not saved
        </span>
      )}
      <button type="button" className="wishlist-text-button" aria-label={`Got it: ${item.name}`} onClick={onGotIt}>
        Got it
      </button>
      <button
        type="button"
        className="wishlist-text-button wishlist-remove"
        aria-label={`Remove ${item.name}`}
        onClick={onRemove}
      >
        Remove
      </button>
    </div>
  );
}

function NoteSheet({
  item,
  draft,
  session,
  onClose,
}: {
  item: WishlistItem;
  draft: NoteDraft | undefined;
  session: WishlistSession;
  onClose: () => void;
}) {
  const [opened] = useState(draft);
  const cancel = () => {
    // A note that had failed before stays marked unless it was changed here.
    if (draft !== opened) session.dropNote(item.itemId);
    onClose();
  };
  return (
    <SheetDialog title="Edit note" subtitle={item.name} onClose={cancel}>
      <textarea
        className="wishlist-note wishlist-note--sheet"
        rows={4}
        maxLength={noteMaximum}
        aria-label={`Note for ${item.name}`}
        value={draft?.text ?? item.note}
        onChange={(event) => session.typeNote(item, event.currentTarget.value)}
      />
      <SheetActions>
        <button type="button" className="sheet-text-button" onClick={cancel}>
          Cancel
        </button>
        <button
          type="button"
          className="sheet-primary"
          onClick={() => {
            void session.saveNote(item.itemId);
            onClose();
          }}
        >
          Save note
        </button>
      </SheetActions>
    </SheetDialog>
  );
}

function WishlistPrintingDialog({
  item,
  session,
  onClose,
}: {
  item: WishlistItem;
  session: WishlistSession;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLElement>(null);
  const close = useRef<(() => void) | null>(null);
  const [opener] = useState(() => document.activeElement);
  useDialogFocusTrap(dialog, true, () => close.current?.(), {
    returnFocus: () => (opener instanceof HTMLElement && opener.isConnected ? opener : rowOf(item.itemId)),
    lockBodyScroll: true,
  });
  return (
    <PrintingPicker
      cardName={item.name}
      oracleId={item.oracleId}
      currentPrintingId={item.printingId ?? undefined}
      currentFinish={item.finish ?? undefined}
      onChoose={(option) =>
        session.editItem(item.itemId, { printingId: option.printingId ?? null, finish: option.finish })
      }
      anyPrinting={{
        current: item.printingId === null && item.finish === null,
        onChoose: () => session.editItem(item.itemId, { printingId: null, finish: null }),
      }}
      onClose={onClose}
      closeRef={close}
      boxRef={dialog}
    />
  );
}

/** An open wishlist, laid out as a custom deck page. */
export function WishlistPage({
  session,
  summary,
  onBack,
  onMenu,
  onMessage,
  onOpenCard,
}: {
  session: WishlistSession;
  /** The box's own name while the cards load. */
  summary: WishlistSummary | undefined;
  onBack: () => void;
  onMenu: (list: WishlistSummary, trigger: HTMLButtonElement) => void;
  onMessage: (message: string) => void;
  onOpenCard?: DecksScreenProps["onOpenCard"];
}) {
  const { list, readError, missing, drafts } = useSyncExternalStore(session.subscribe, session.getState);
  const [collectionOnly, setCollectionOnly] = useState(false);
  const [menu, setMenu] = useState<{ entry: DeckEntry; x: number; y: number } | null>(null);
  const [dialog, setDialog] = useState<{
    kind: "printing" | "note" | "remove" | "got-it";
    itemId: string;
  } | null>(null);
  const page = useRef<HTMLElement>(null);
  const bar = useRef<HTMLElement>(null);
  const items = list?.items;
  const entries = useMemo(() => items?.map(wishlistDeckEntry), [items]);
  const factsByEntry = useMemo(() => new Map(list?.facts.map((fact) => [fact.entryId, fact])), [list?.facts]);
  const { preview, showHoverPreview, variants } = useDeckHoverPreview({
    entries,
    factsByEntry,
    warmupKey: list ? session.wishlistId : null,
    unavailableMessage: () => undefined,
  });

  const unavailable = missing || (!list && Boolean(readError));
  useLayoutEffect(() => (!unavailable && bar.current ? publishDeckBar(bar.current) : undefined), [unavailable]);

  // The browser drops the focus of a removed row, so it goes to the next card, or to the search after the last one.
  const removed = useRef<{ itemId: string; next: string | undefined } | null>(null);
  useEffect(() => {
    const gone = removed.current;
    if (!gone || !items || items.some((item) => item.itemId === gone.itemId)) return;
    if (dialog?.itemId === gone.itemId) return;
    removed.current = null;
    if (document.activeElement && document.activeElement !== document.body && document.activeElement.isConnected)
      return;
    const next = gone.next === undefined ? null : rowOf(gone.next);
    (next ?? page.current?.querySelector<HTMLElement>(".deck-construction-search-input"))?.focus({
      preventScroll: Boolean(next),
    });
  }, [items, dialog]);

  const report = (result: Promise<string>) =>
    result.then((message) => {
      if (message) onMessage(message);
      return message;
    });
  const itemOf = (itemId: string | undefined) => items?.find((item) => item.itemId === itemId);
  const remove = (item: WishlistItem) => {
    const rows = [...(page.current?.querySelectorAll<HTMLElement>(".deck-card-list [data-entry-id]") ?? [])].map(
      (row) => row.dataset.entryId,
    );
    const at = rows.indexOf(item.itemId);
    removed.current = { itemId: item.itemId, next: rows[at + 1] ?? rows[at - 1] };
    return report(session.removeItem(item.itemId));
  };
  const askRemove = (item: WishlistItem) => {
    if (!(drafts[item.itemId]?.text ?? item.note)) return remove(item);
    setDialog({ kind: "remove", itemId: item.itemId });
    return Promise.resolve("");
  };
  const openGot = (item: WishlistItem) => {
    const rows = [...(page.current?.querySelectorAll<HTMLElement>(".deck-card-list [data-entry-id]") ?? [])].map(
      (row) => row.dataset.entryId,
    );
    const at = rows.indexOf(item.itemId);
    removed.current = { itemId: item.itemId, next: rows[at + 1] ?? rows[at - 1] };
    rowOf(item.itemId)?.querySelector<HTMLElement>('button[aria-label^="Got it:"]')?.focus({ preventScroll: true });
    setDialog({ kind: "got-it", itemId: item.itemId });
  };
  const changeQuantity = (itemId: string, delta: number) => {
    const item = itemOf(itemId);
    if (!item) return Promise.resolve("");
    return item.quantity + delta < 1 ? askRemove(item) : report(session.changeQuantity(itemId, delta));
  };
  const edits: CardListEdits = {
    listName: "wishlist",
    pinnedEntryId: menu?.entry.entryId ?? dialog?.itemId,
    setContextMenu: setMenu,
    changeEntryQuantity: changeQuantity,
    setQuantity: (entry, quantity) => {
      const item = itemOf(entry.entryId);
      if (!item) return Promise.resolve("");
      return quantity < 1 ? askRemove(item) : report(session.editItem(item.itemId, { quantity }));
    },
    details: (entry) => {
      const item = itemOf(entry.entryId);
      return (
        item && (
          <WishlistDetails
            item={item}
            labels={list!.printingLabels}
            owned={list!.owned[item.oracleId] ?? 0}
            draft={drafts[item.itemId]}
            session={session}
            onPrinting={() => setDialog({ kind: "printing", itemId: item.itemId })}
            onGotIt={() => openGot(item)}
            onRemove={() => void askRemove(item)}
          />
        )
      );
    },
  };

  const back = (
    <button
      type="button"
      className="back-to-directory deck-back-button"
      aria-label="Back to wishlists"
      title="Back to wishlists"
      onClick={onBack}
    >
      <Icon name="back" className="back-arrow-icon" />
    </button>
  );
  if (unavailable)
    return (
      <section className="decks-screen decks-screen--detail wishlist-page">
        {back}
        <section className="empty-state">
          <h1>{missing ? "This wishlist does not exist any more" : "This wishlist could not be read"}</h1>
          <p>{missing ? "It may have been deleted in another window." : readError}</p>
          {missing ? (
            <button type="button" className="secondary-button" onClick={onBack}>
              See all wishlists
            </button>
          ) : (
            <button type="button" className="secondary-button" onClick={() => void session.load()}>
              Try again
            </button>
          )}
        </section>
      </section>
    );

  const name = list?.name ?? summary?.name ?? "Wishlist";
  const covered = list
    ? [...Map.groupBy(list.items, (item) => item.oracleId)].reduce(
        (sum, [oracleId, wanted]) =>
          sum +
          Math.min(
            list.owned[oracleId] ?? 0,
            wanted.reduce((copies, item) => copies + item.quantity, 0),
          ),
        0,
      )
    : 0;
  const separator = (
    <span className="deck-validation-separator" aria-hidden="true">
      ·
    </span>
  );
  const dialogItem = itemOf(dialog?.itemId);
  const unsavedNotes = Object.entries(drafts).filter(
    ([itemId, draft]) => draft.state === "failed" || (items && !itemOf(itemId)),
  );
  return (
    <section ref={page} className="decks-screen decks-screen--detail wishlist-page">
      <h1 className="visually-hidden">{name}</h1>
      {/* One lasting parent: a notice added straight to the screen would remeasure the pinned bar while it is stuck. */}
      <div className="wishlist-notices">
        {list && readError && <p role="alert">The latest list could not be read. {readError}</p>}
        {unsavedNotes.map(([itemId, draft]) => (
          <div key={itemId} className="deck-save-failure" role="alert">
            {itemOf(itemId) ? (
              <>
                <span>
                  The note on “{draft.name}” is not saved. {draft.message}
                </span>
                <button type="button" className="secondary-button" onClick={() => void session.saveNote(itemId)}>
                  Try again
                </button>
              </>
            ) : (
              <span>
                “{draft.name}” is no longer in this wishlist, so its note was not saved: “{draft.text}”
              </span>
            )}
            <button type="button" className="secondary-button" onClick={() => session.dropNote(itemId)}>
              Discard note
            </button>
          </div>
        ))}
      </div>
      <div className="deck-detail-layout">
        <div className="deck-editor">
          <div className="deck-content">
            <DeckConstructionSearch
              barRef={bar}
              back={back}
              listName="wishlist"
              deckId={session.wishlistId}
              busy={!list}
              collectionOnly={collectionOnly}
              onCollectionOnlyChange={setCollectionOnly}
              collectionToggle={null}
              onError={onMessage}
              onAdd={(match) => {
                // A printed name such as a crossover card's own wants that printing; any other card starts on any.
                const printing = match.flavorPrinting && match.addPrinting;
                void report(
                  session.addCard({
                    oracleId: match.oracleId,
                    ...(printing && { printingId: printing.printingId, finish: printing.finish }),
                  }),
                );
                return true;
              }}
              above={
                <div className="deck-bar-summary is-visible">
                  <DeckBarName deckName={name} visible={false} className="deck-bar-summary-name" />
                  {list && (
                    <>
                      <div className="deck-bar-summary-details" role="group" aria-label="Wishlist totals">
                        <div className="deck-validation-line">
                          <strong>{wishlistCards(list)}</strong>
                          {separator}
                          <span>{wishlistValue(list)}</span>
                          {separator}
                          <span>{covered.toLocaleString("en-US")} already owned</span>
                        </div>
                      </div>
                      <div className="decks-actions">
                        <button
                          type="button"
                          className="secondary-button deck-actions-trigger"
                          aria-label="Wishlist actions"
                          aria-haspopup="menu"
                          onClick={(event) => onMenu(list, event.currentTarget)}
                        >
                          <Icon name="dots" className="ui-icon--button" />
                        </button>
                      </div>
                    </>
                  )}
                </div>
              }
            />
            {!list ? (
              <p role="status">Loading wishlist…</p>
            ) : list.items.length ? (
              <DeckCardList
                edits={edits}
                entries={entries!}
                factsByEntry={factsByEntry}
                preview={preview}
                onHoverCard={showHoverPreview}
                onOpenCard={onOpenCard}
                previewVariants={variants}
                productTokens={[]}
              />
            ) : (
              <p className="wishlist-empty">No cards yet. Search above to add the first one.</p>
            )}
          </div>
        </div>
      </div>
      {menu && itemOf(menu.entry.entryId) && (
        <DeckContextMenu
          key={`${menu.entry.entryId}:${menu.x}:${menu.y}`}
          entry={menu.entry}
          x={menu.x}
          y={menu.y}
          onQuantity={(delta) => {
            const itemId = menu.entry.entryId;
            setMenu(null);
            rowOf(itemId)?.focus({ preventScroll: true });
            void changeQuantity(itemId, delta);
          }}
          onChangePrinting={() => {
            setMenu(null);
            setDialog({ kind: "printing", itemId: menu.entry.entryId });
          }}
          onGotIt={() => {
            setMenu(null);
            const item = itemOf(menu.entry.entryId);
            if (item) openGot(item);
          }}
          onEditNote={() => {
            setMenu(null);
            rowOf(menu.entry.entryId)?.focus({ preventScroll: true });
            setDialog({ kind: "note", itemId: menu.entry.entryId });
          }}
          onRemove={() => {
            setMenu(null);
            rowOf(menu.entry.entryId)?.focus({ preventScroll: true });
            void askRemove(itemOf(menu.entry.entryId)!);
          }}
          onClose={() => setMenu(null)}
        />
      )}
      {dialog?.kind === "printing" && dialogItem && (
        <WishlistPrintingDialog item={dialogItem} session={session} onClose={() => setDialog(null)} />
      )}
      {dialog?.kind === "got-it" && dialogItem && (
        <WishlistGotItDialog
          item={dialogItem}
          labels={list!.printingLabels}
          note={drafts[dialogItem.itemId]?.text ?? dialogItem.note}
          session={session}
          onClose={() => {
            removed.current = null;
            setDialog(null);
          }}
          onDone={(result) => {
            notifyCollectionPublicationChanged();
            onMessage(`Added ${result.quantity} ${dialogItem.name} to ${result.binderName}.`);
            if (!result.removed) removed.current = null;
            setDialog(null);
          }}
        />
      )}
      {dialog?.kind === "note" && dialogItem && (
        <NoteSheet
          item={dialogItem}
          draft={drafts[dialogItem.itemId]}
          session={session}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === "remove" && dialogItem && (
        <SheetDialog title={`Remove ${dialogItem.name}?`} onClose={() => setDialog(null)}>
          <p>Its note goes with it: “{drafts[dialogItem.itemId]?.text ?? dialogItem.note}”</p>
          <SheetActions>
            <button type="button" className="sheet-text-button" onClick={() => setDialog(null)}>
              Cancel
            </button>
            <button
              type="button"
              className="sheet-danger"
              onClick={() => {
                setDialog(null);
                void remove(dialogItem);
              }}
            >
              Remove
            </button>
          </SheetActions>
        </SheetDialog>
      )}
    </section>
  );
}
