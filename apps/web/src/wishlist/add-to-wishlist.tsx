import { type Finish, type WishlistResponse, type WishlistSummary, wishlistResponseSchema } from "@mtg-tool/shared";
import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, parseWire, writeApiJson } from "../api/client.js";
import {
  type UndoWantAction,
  addWant,
  messageOf,
  readLists,
  undoWant,
  wishlistNameMaxLength,
} from "./wishlist-writes.js";

export type AddToWishlistCard = {
  cardName: string;
  printingId?: string;
  finish?: Finish | null;
};

/** One card's step in the shared add panel: pick or create a wishlist, add one copy, and undo it. */
export function AddToWishlistStep({
  card,
  writeToken,
  busy,
  resolveOracleId,
}: {
  card: AddToWishlistCard;
  writeToken: string;
  busy: { current: boolean };
  resolveOracleId: () => Promise<string>;
}) {
  const [lists, setLists] = useState<WishlistSummary[] | null>(null);
  const [catalogReview, setCatalogReview] = useState<WishlistResponse["catalogReview"]>(undefined);
  const [readError, setReadError] = useState("");
  const [listAttempt, setListAttempt] = useState(0);
  const [target, setTarget] = useState<{ wishlistId: string; name: string } | null>(null);
  const [nameForm, setNameForm] = useState(false);
  const [name, setName] = useState("");
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState("");
  const [alert, setAlert] = useState("");
  const [undo, setUndo] = useState<UndoWantAction | null>(null);
  const [failedId, setFailedId] = useState("");
  const undoButton = useRef<HTMLButtonElement>(null);

  const runExclusive = useCallback(
    async (work: () => Promise<void>) => {
      if (busy.current) return;
      busy.current = true;
      setSaving(true);
      try {
        await work();
      } finally {
        busy.current = false;
        setSaving(false);
      }
    },
    [busy],
  );

  const performAdd = useCallback(
    async (wishlistId: string, nameHint: string, before?: WishlistResponse) => {
      setTarget({ wishlistId, name: nameHint });
      setAlert("");
      setStatus("");
      setUndo(null);
      setFailedId("");
      try {
        const oracleId = await resolveOracleId();
        const result = await addWant({
          wishlistId,
          oracleId,
          printingId: card.printingId ?? null,
          finish: card.finish ?? null,
          quantity: 1,
          writeToken,
          ...(before ? { before } : {}),
        });
        if (result.previousQuantity !== null) {
          setStatus(
            `“${result.added.name}” is already on “${result.list.name}”. Quantity is now ${result.added.quantity}.`,
          );
        } else {
          setStatus(`Added to “${result.list.name}”.`);
        }
        setUndo(result.undo);
      } catch (error) {
        setAlert(`The card was not added. ${messageOf(error)}`);
        setFailedId(wishlistId);
      }
    },
    [card.finish, card.printingId, resolveOracleId, writeToken],
  );

  const addToList = useCallback(
    (wishlistId: string, nameHint: string, before?: WishlistResponse) =>
      runExclusive(() => performAdd(wishlistId, nameHint, before)),
    [performAdd, runExclusive],
  );

  // Read through a ref: a new write token or previewed card must not run the one-list add a second time.
  const latestAdd = useRef(addToList);
  latestAdd.current = addToList;

  useEffect(() => {
    let cancelled = false;
    setLists(null);
    setReadError("");
    setTarget(null);
    setNameForm(false);
    setAlert("");
    setStatus("");
    setUndo(null);
    setFailedId("");
    readLists()
      .then((body) => {
        if (cancelled) return;
        setLists(body.wishlists);
        setCatalogReview(body.catalogReview);
        if (body.wishlists.length === 1) {
          const only = body.wishlists[0]!;
          void latestAdd.current(only.wishlistId, only.name);
        }
      })
      .catch((error) => {
        if (!cancelled) setReadError(messageOf(error));
      });
    return () => {
      cancelled = true;
    };
  }, [listAttempt]);

  useEffect(() => {
    if (undo) undoButton.current?.focus({ preventScroll: true });
  }, [undo]);

  const createAndAdd = async () => {
    const trimmed = name.trim().normalize("NFC");
    if (!trimmed) {
      setAlert("Can't be empty");
      return;
    }
    setAlert("");
    await runExclusive(async () => {
      try {
        const created = parseWire(
          wishlistResponseSchema,
          await writeApiJson("/api/wishlists", {
            method: "POST",
            writeToken,
            body: { name: trimmed, expectedCatalogReview: catalogReview },
          }),
        );
        setNameForm(false);
        await performAdd(created.wishlistId, created.name, created);
      } catch (error) {
        setAlert(messageOf(error));
      }
    });
  };

  const undoAdd = () => {
    if (!undo) return;
    const action = undo;
    setAlert("");
    setStatus("");
    void runExclusive(async () => {
      try {
        await undoWant(action, { writeToken });
        setUndo(null);
        setStatus("Undone.");
      } catch (error) {
        if (error instanceof ApiError && error.status === 409) {
          setUndo(null);
          setStatus("The wishlist changed since, so nothing was undone.");
        } else {
          setAlert(`Nothing was undone. ${messageOf(error)}`);
        }
      }
    });
  };

  const retryAdd = (wishlistId: string) => {
    setAlert("");
    void addToList(wishlistId, target?.name ?? "");
  };

  if (readError)
    return (
      <div className="add-to-deck-form">
        <p className="add-to-deck-message" role="alert">
          {readError}
        </p>
        <div className="add-to-deck-form-actions">
          <button type="button" className="secondary-button" onClick={() => setListAttempt((attempt) => attempt + 1)}>
            Try again
          </button>
        </div>
      </div>
    );
  if (!lists)
    return (
      <p className="add-to-deck-note" role="status">
        Loading wishlists…
      </p>
    );
  const showNameForm = !target && (lists.length === 0 || nameForm);
  const showChoices = !target && !showNameForm && lists.length > 1;
  return (
    <div className="add-to-wishlist-step">
      {showNameForm && (
        <div className="add-to-deck-form">
          <label>
            Wishlist name
            <input
              autoFocus
              disabled={saving}
              maxLength={wishlistNameMaxLength}
              value={name}
              onChange={(event) => {
                setName(event.target.value);
                if (alert) setAlert("");
              }}
            />
          </label>
          {alert && (
            <p className="add-to-deck-message" role="alert">
              {alert}
            </p>
          )}
          <div className="add-to-deck-form-actions">
            {lists.length > 1 && (
              <button
                type="button"
                className="secondary-button"
                disabled={saving}
                onClick={() => {
                  setNameForm(false);
                  setAlert("");
                }}
              >
                Back
              </button>
            )}
            <button type="button" className="primary-button" disabled={saving} onClick={() => void createAndAdd()}>
              {saving ? "Adding…" : "Create and add"}
            </button>
          </div>
        </div>
      )}
      {showChoices && (
        <div className="add-to-deck-options">
          {lists.map((list, index) => (
            <button
              key={list.wishlistId}
              type="button"
              autoFocus={index === 0}
              disabled={saving}
              onClick={() => void addToList(list.wishlistId, list.name)}
            >
              {list.name}
            </button>
          ))}
          <button
            type="button"
            onClick={() => {
              setNameForm(true);
              setAlert("");
            }}
          >
            New wishlist
          </button>
        </div>
      )}
      {!showNameForm && !showChoices && (
        <>
          {saving && (
            <p className="add-to-deck-message" role="status">
              Adding…
            </p>
          )}
          {status && (
            <div className="add-to-deck-form-actions add-to-wishlist-result">
              <p className="add-to-deck-message" role="status">
                {status}
              </p>
              {undo && (
                <button ref={undoButton} type="button" className="secondary-button" disabled={saving} onClick={undoAdd}>
                  Undo
                </button>
              )}
            </div>
          )}
          {alert && (
            <p className="add-to-deck-message" role="alert">
              {alert}
            </p>
          )}
          {failedId && (
            <div className="add-to-deck-form-actions">
              <button type="button" className="primary-button" disabled={saving} onClick={() => retryAdd(failedId)}>
                Try again
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
