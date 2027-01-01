import {
  type DeckPrintingOption,
  type Finish,
  namedCollectionUndoResponseSchema,
  type TokenPrintingOption,
} from "@mtg-tool/shared";
import { useEffect, useRef, useState } from "react";
import { ApiError, parseWire, writeApiJson } from "../api/client.js";
import { CardView, type ShownPrinting } from "../cards/card-view.js";
import { AddToBinderDialog } from "../collection/add-to-binder-dialog.js";
import { notifyCollectionPublicationChanged } from "../collection/collection-publication-signal.js";
import { readPrintingLanguagePreference } from "../printing-language-preference.js";
import { Icon } from "../shared/icons.js";
import { focusFirstIn } from "../shared/modal-focus.js";
import { AddToDeckAction } from "./add-to-deck.js";
import { deckBoardLabels } from "./deck-construction-search.js";
import type { DeckCardNavigation } from "./deck-navigation.js";
import type { DeckEditorActions } from "./deck-screen-types.js";
import type { DeckSaveState } from "./edit-buffer.js";
import {
  readTokenPrintings,
  TokenPrintingDialog,
  tokenPrintingChoices,
  tokenReplacement,
} from "./token-printing-picker.js";

const editBoards = ["mainboard", "sideboard", "maybeboard", "commander"] as const;
const editingUnavailable = "Deck editing is unavailable.";

/** The card view over an open deck, precon or wishlist: one row of it, or one of a deck's tokens. */
export function DeckCardDetails({
  owner,
  items,
  item: shownItem,
  printingId,
  editor,
  saveState,
  writeToken,
  onShow,
  onTokenReplaced,
  onStep,
  onClose,
}: {
  owner: "deck" | "precon" | "wishlist";
  /** Every row of the list, once it is known. */
  items?: DeckCardNavigation[];
  item?: DeckCardNavigation;
  printingId: string;
  /** Read when an edit runs: the deck page hands out new actions on every render. */
  editor: () => DeckEditorActions | null;
  saveState?: DeckSaveState;
  writeToken: string;
  onShow: (printingId: string, entryId?: string) => void;
  onTokenReplaced: (entryId: string, printingId: string, tokenId: string) => void;
  onStep?: (offset: number) => void;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const [message, setMessage] = useState("");
  const [tokenDialogOpen, setTokenDialogOpen] = useState(false);
  const tokenDialogButton = useRef<HTMLButtonElement>(null);
  const actionsBox = useRef<HTMLDivElement>(null);
  // An edit can replace the row before the address follows it; the row it started from stays until then.
  const lastItem = useRef(shownItem);
  if (shownItem) lastItem.current = shownItem;
  const item = shownItem ?? (busy ? lastItem.current : undefined);
  const steps = useRef(0);

  const editable = Boolean(owner === "deck" && item?.editable);
  const tokenEditable = Boolean(owner === "deck" && item?.tokenEditable);
  const tokenName = item?.token ? item.name : undefined;
  const tokenTypeLine = item?.token ? item.typeLine : undefined;
  const [listing, setListing] = useState<{ name: string; typeLine?: string; options: TokenPrintingOption[] }>();
  const keptTokenPrintings = useRef(new Map<string, ReadonlySet<string>>());
  useEffect(() => {
    if (!tokenName) return;
    const controller = new AbortController();
    const settle = (options: TokenPrintingOption[]) => {
      if (!controller.signal.aborted) setListing({ name: tokenName, typeLine: tokenTypeLine, options });
    };
    readTokenPrintings({ name: tokenName, typeLine: tokenTypeLine }, controller.signal).then(settle, () => settle([]));
    return () => controller.abort();
  }, [tokenName, tokenTypeLine]);
  const tokenListing =
    tokenName && listing?.name === tokenName && listing.typeLine === tokenTypeLine ? listing.options : undefined;
  const tokenListingKey = tokenListing ? `${tokenName}\u0000${tokenTypeLine ?? ""}` : undefined;
  useEffect(() => {
    if (!tokenListing || !tokenListingKey || keptTokenPrintings.current.has(tokenListingKey)) return;
    const initial = tokenListing.filter(
      (option) =>
        option.lang === "en" ||
        option.printingId === item?.printingId ||
        option.printingId === item?.replaces ||
        readPrintingLanguagePreference(),
    );
    keptTokenPrintings.current.set(tokenListingKey, new Set(initial.map((option) => option.printingId)));
  }, [tokenListing, tokenListingKey, item?.printingId, item?.replaces]);
  const keptTokenPrintingIds = tokenListingKey ? keptTokenPrintings.current.get(tokenListingKey) : undefined;
  const english = tokenListing?.filter(
    (option) =>
      option.lang === "en" ||
      option.printingId === item?.printingId ||
      option.printingId === item?.replaces ||
      readPrintingLanguagePreference() ||
      keptTokenPrintingIds?.has(option.printingId),
  );

  const run = async (operation: (actions: DeckEditorActions) => Promise<string>, before?: string) => {
    if (pending.current) return;
    const actions = editor();
    if (!actions) return setMessage(editingUnavailable);
    pending.current = true;
    const step = steps.current;
    setBusy(true);
    setMessage("Saving deck change…");
    let result: string;
    try {
      result = await operation(actions);
    } catch (error) {
      result = (error as Error).message;
    }
    pending.current = false;
    setBusy(false);
    // Stepping on while the edit ran leaves its words, and its row, behind.
    if (step !== steps.current) return;
    setMessage(result);
    if (before && result.startsWith(before)) onClose();
  };
  const goOn = (offset: number) => {
    steps.current += 1;
    setMessage("");
    setTokenDialogOpen(false);
    onStep?.(offset);
  };

  const usePrinting = (option: DeckPrintingOption) => {
    const row = item!;
    const step = steps.current;
    void run(async (actions) => {
      if (row.token) {
        const source = tokenListing?.find((candidate) => candidate.printingId === option.printingId);
        if (!source) return "This token printing is no longer listed.";
        const problem = await actions.saveTokenPrinting(tokenTarget(row), tokenReplacement(tokenTarget(row), source));
        if (!problem && step === steps.current) onTokenReplaced(row.entryId, source.printingId, source.printingId);
        return problem;
      }
      const { message: result, entryId } = await actions.moveCopy(row.entryId, option);
      if (entryId && step === steps.current) onShow(option.printingId, entryId);
      return result;
    });
  };

  const inDeck = new Map<string, number>();
  for (const row of items ?? [])
    if (row.printingLocked && row.printingId && !row.token)
      inDeck.set(row.printingId, (inDeck.get(row.printingId) ?? 0) + row.quantity);

  return (
    <CardView
      oracleId={item && !item.token && item.oracleId ? item.oracleId : undefined}
      printingId={printingId}
      row={{
        printingId: item?.printingId,
        finish: item?.finish,
        printingSaved: Boolean(item?.printingLocked),
        inDeck: owner !== "deck" || item?.token ? undefined : items ? inDeck : null,
        token:
          tokenName === undefined
            ? undefined
            : {
                name: tokenName,
                typeLine: tokenTypeLine,
                options: english && tokenPrintingChoices(english),
              },
      }}
      onShowPrinting={(_oracleId, id) => {
        if (!pending.current) setMessage("");
        onShow(id, item?.entryId);
      }}
      onPrevious={onStep && (() => goOn(-1))}
      onNext={onStep && (() => goOn(1))}
      onClose={onClose}
      actions={(shown) =>
        owner === "wishlist" ? (
          <WishlistCardActions shown={shown} writeToken={writeToken} />
        ) : (
          <div ref={actionsBox}>
            {editable && item && (
              <div className="card-view-action-row" role="group" aria-label="Deck card editing">
                {item.board !== "commander" && (
                  <div className="card-view-stepper">
                    <button
                      type="button"
                      className="secondary-button"
                      aria-disabled={busy || undefined}
                      aria-label={
                        item.quantity === 1 ? `Remove last copy of ${item.name}` : `Decrease ${item.name} quantity`
                      }
                      onClick={() =>
                        void run(
                          (actions) => actions.changeQuantity(item.entryId, -1),
                          `${item.name} removed from the deck.`,
                        )
                      }
                    >
                      <Icon name="minus" className="ui-icon--button" />
                    </button>
                    <span aria-label={`Quantity ${item.quantity}`}>{item.quantity}</span>
                    <button
                      type="button"
                      className="secondary-button"
                      aria-disabled={busy || undefined}
                      disabled={item.quantity >= 10_000}
                      aria-label={`Increase ${item.name} quantity`}
                      onClick={() => void run((actions) => actions.changeQuantity(item.entryId, 1))}
                    >
                      <Icon name="plus" className="ui-icon--button" />
                    </button>
                  </div>
                )}
                <div className="card-view-finishes card-view-boards" role="group" aria-label="Move card to board">
                  {editBoards.map((board) => (
                    <button
                      type="button"
                      key={board}
                      aria-pressed={item.board === board}
                      aria-disabled={busy || undefined}
                      onClick={() => void run((actions) => actions.moveBoard(item.entryId, board))}
                    >
                      {deckBoardLabels[board]}
                    </button>
                  ))}
                </div>
                <button
                  type="button"
                  className="secondary-button"
                  aria-disabled={busy || undefined}
                  onClick={() =>
                    void run((actions) => actions.remove(item.entryId), `${item.name} removed from the deck.`)
                  }
                >
                  Remove
                </button>
              </div>
            )}
            {tokenEditable && tokenListing?.length === 0 && (
              <button
                ref={tokenDialogButton}
                type="button"
                className="secondary-button"
                aria-expanded={tokenDialogOpen}
                onClick={() => setTokenDialogOpen(true)}
              >
                Change printing
              </button>
            )}
            {/* Kept while empty, so a message never moves the printings below it. */}
            {(message || editable || tokenEditable) && (
              <div className="card-view-use">
                {(editable || tokenEditable) && shown.hasChoices && (
                  <button
                    type="button"
                    className="primary-button"
                    aria-disabled={busy || shown.inRow || Boolean(refused(shown)) || undefined}
                    title={refused(shown)}
                    onClick={() => {
                      if (shown.option && !shown.inRow && !refused(shown)) usePrinting(shown.option);
                    }}
                  >
                    {item && item.quantity > 1 ? "Use this printing for 1 copy" : "Use this printing"}
                  </button>
                )}
                <p className="card-view-status" role="status">
                  {message}
                </p>
              </div>
            )}
            {(editable || tokenEditable) && saveState === "failed" && (
              <p className="card-view-status">
                <span role="alert">Changes not saved</span>
                <button
                  type="button"
                  className="secondary-button"
                  onClick={() => {
                    // The button goes away while the save runs.
                    focusFirstIn(actionsBox.current?.closest("dialog") ?? null);
                    void editor()?.retrySave();
                  }}
                >
                  Retry
                </button>
              </p>
            )}
            {tokenDialogOpen && item?.token && (
              <TokenPrintingDialog
                token={tokenTarget(item)}
                currentPrintingId={item.printingId}
                onSave={async (token, replacement) => {
                  const actions = editor();
                  if (!actions) return editingUnavailable;
                  const step = steps.current;
                  const problem = await actions.saveTokenPrinting(token, replacement);
                  if (!problem && step === steps.current)
                    onTokenReplaced(
                      item.entryId,
                      replacement.image?.printingId ?? replacement.relatedScryfallId,
                      replacement.relatedScryfallId,
                    );
                  return problem;
                }}
                onClose={() => {
                  setTokenDialogOpen(false);
                  window.requestAnimationFrame(() => tokenDialogButton.current?.focus());
                }}
              />
            )}
          </div>
        )
      }
    />
  );
}

const refused = ({ refusal, option }: ShownPrinting) =>
  refusal ?? (!option || option.eligible === false ? "This printing is unavailable." : undefined);

function tokenTarget(item: DeckCardNavigation) {
  return {
    relatedScryfallId: item.entryId,
    name: item.name,
    ...(item.typeLine ? { typeLine: item.typeLine } : {}),
  };
}

/** What the Cards tab offers for the printing on show, without the wishlist the card is already on. */
function WishlistCardActions({
  shown: { refusal, ...card },
  writeToken,
}: {
  shown: ShownPrinting;
  writeToken: string;
}) {
  const key = `${card.oracleId}|${card.printingId ?? ""}|${card.finish ?? ""}`;
  const [target, setTarget] = useState<{ key: string; printingId: string; finish: Finish } | null>(null);
  const [notice, setNotice] = useState<{
    key: string;
    text: string;
    undo?: { collectionId: string; snapshotId: string };
  } | null>(null);
  const [undoing, setUndoing] = useState(false);
  const undoAdd = async () => {
    const action = notice?.undo;
    if (!notice || !action || undoing) return;
    setUndoing(true);
    let text = "Undone.";
    try {
      parseWire(
        namedCollectionUndoResponseSchema,
        await writeApiJson(`/api/collection/named/collections/${encodeURIComponent(action.collectionId)}/undo`, {
          method: "POST",
          writeToken,
          body: { expectedActiveSnapshotId: action.snapshotId },
        }),
      );
      notifyCollectionPublicationChanged();
    } catch (error) {
      text =
        error instanceof ApiError && (error.status === 409 || error.status === 404)
          ? "This binder changed since, so nothing was undone."
          : `Nothing was undone. ${(error as Error).message}`;
    }
    setNotice((current) => (current === notice ? { key: notice.key, text } : current));
    setUndoing(false);
  };
  return (
    <>
      <AddToDeckAction
        key={card.oracleId}
        card={card}
        writeToken={writeToken}
        refusal={refusal}
        hideWishlist
        onAddToBinder={() => {
          if (card.printingId && card.finish) setTarget({ key, printingId: card.printingId, finish: card.finish });
        }}
      />
      {notice?.key === key && (
        <div className="add-to-deck-form-actions add-to-wishlist-result">
          <p className="add-to-deck-message" role="status">
            {notice.text}
          </p>
          {notice.undo && (
            <button type="button" className="secondary-button" disabled={undoing} onClick={() => void undoAdd()}>
              Undo
            </button>
          )}
        </div>
      )}
      {target?.key === key && (
        <AddToBinderDialog
          card={{
            cardName: card.cardName,
            printingId: target.printingId,
            finish: target.finish,
            setCode: card.setCode ?? "",
            collectorNumber: card.collectorNumber ?? "",
            language: card.language || undefined,
          }}
          writeToken={writeToken}
          onClose={() => setTarget(null)}
          onDone={(result) => {
            setTarget(null);
            setNotice({
              key,
              text: `Added ${result.quantity} ${result.quantity === 1 ? "copy" : "copies"} to “${result.binderName}”.`,
              undo: { collectionId: result.collectionId, snapshotId: result.snapshotId },
            });
            notifyCollectionPublicationChanged();
          }}
        />
      )}
    </>
  );
}
