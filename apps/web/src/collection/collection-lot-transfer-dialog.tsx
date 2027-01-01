import {
  type NamedCollectionLotTransferRequest,
  type NamedCollectionLotTransferResponse,
  namedCollectionLotTransferResponseSchema,
} from "@mtg-tool/shared";
import { useEffect, useId, useRef, useState } from "react";
import { ApiError, parseWire, writeApiJson } from "../api/client.js";
import { useBackdropDismiss } from "../shared/backdrop-dismiss.js";
import { containFocus, lockPageScroll } from "../shared/modal-focus.js";
import type { CollectionItem } from "../shared/types.js";
import { BinderChoice, type OtherBinder } from "./binder-choice.js";
import "./collection-retirement.css";

export type LotTransferAction = NamedCollectionLotTransferRequest["action"];

const labels = {
  move: { verb: "Move", pending: "Moving…" },
  copy: { verb: "Copy", pending: "Copying…" },
  remove: { verb: "Remove", pending: "Removing…" },
} satisfies Record<LotTransferAction, { verb: string; pending: string }>;

/** Moves, copies or removes some copies of one binder card. */
export function CollectionLotTransferDialog({
  action,
  item,
  collectionId,
  binderName,
  expectedActiveSnapshotId,
  writeToken,
  trigger,
  onClose,
  onReload,
  onDone,
}: {
  action: LotTransferAction;
  item: CollectionItem;
  collectionId: string;
  binderName: string;
  expectedActiveSnapshotId: string;
  writeToken: string;
  trigger: HTMLElement | null;
  onClose: () => void;
  onReload: () => void;
  onDone: (result: NamedCollectionLotTransferResponse, targetName: string | null) => void;
}) {
  const [quantity, setQuantity] = useState("1");
  const [bindersReady, setBindersReady] = useState(false);
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<{ message: string; reload: boolean } | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const writing = useRef(false);
  const titleId = useId();
  const quantityErrorId = useId();
  const cardName = item.displayName ?? item.cardName;
  const { verb, pending: pendingText } = labels[action];
  const [target, setTarget] = useState<OtherBinder | undefined>(undefined);
  const count = Number(quantity);
  const quantityValid = /^\d+$/u.test(quantity) && count >= 1 && count <= item.quantity;
  const close = () => {
    if (!writing.current) onClose();
  };
  const backdrop = useBackdropDismiss(close, !pending);

  useEffect(() => {
    const element = dialog.current;
    if (!element) return;
    const restore = lockPageScroll();
    element.showModal();
    cancel.current?.focus();
    return () => {
      element.close();
      restore();
      window.requestAnimationFrame(() => {
        if (trigger?.isConnected && !trigger.closest("[hidden], [inert]")) trigger.focus({ preventScroll: true });
      });
    };
  }, [trigger]);

  const ready = quantityValid && Boolean(writeToken) && !failure?.reload && (action === "remove" || Boolean(target));
  const submit = async () => {
    if (writing.current || !ready) return;
    writing.current = true;
    // The main button is about to be disabled; focus must stay in this dialog so Escape still works.
    cancel.current?.focus();
    setPending(true);
    setFailure(null);
    try {
      const result = parseWire(
        namedCollectionLotTransferResponseSchema,
        await writeApiJson(
          `/api/collection/named/collections/${encodeURIComponent(collectionId)}/lots/${encodeURIComponent(item.lotId)}/transfer`,
          {
            method: "POST",
            body: {
              action,
              expectedActiveSnapshotId,
              quantity: count,
              ...(target
                ? { target: { collectionId: target.id, expectedActiveSnapshotId: target.activeSnapshotId } }
                : {}),
            },
            writeToken,
          },
        ),
      );
      if (result.lotId !== item.lotId || result.collectionId !== collectionId)
        throw new Error("The result did not match this card.");
      onDone(result, target?.displayName ?? null);
    } catch (error) {
      const status = error instanceof ApiError ? error.status : 0;
      const stale = status === 409 || status === 404;
      setFailure({
        message: stale
          ? "A binder changed in another window. Reload the binder and try again."
          : status
            ? (error as Error).message
            : "The change could not be confirmed. Reload the binder to check its result.",
        reload: stale || !status,
      });
    } finally {
      writing.current = false;
      setPending(false);
    }
  };

  return (
    <dialog
      ref={dialog}
      className="collection-retirement-dialog"
      aria-labelledby={titleId}
      aria-busy={pending}
      onCancel={(event) => {
        event.preventDefault();
        close();
      }}
      {...backdrop}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.stopPropagation();
          // A repeated Escape closes a dialog natively even when cancel is prevented.
          if (writing.current) event.preventDefault();
        }
        containFocus(event.currentTarget, event);
      }}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <header className="collection-retirement-dialog-head">
          <h2 id={titleId}>{action === "remove" ? `Remove from ${binderName}?` : `${verb} ${cardName} to binder`}</h2>
        </header>
        <div className="collection-retirement-dialog-body">
          {action === "remove" && <p>{cardName}</p>}
          {action !== "remove" && (
            <BinderChoice
              collectionId={collectionId}
              writeToken={writeToken}
              disabled={pending}
              onSelect={setTarget}
              onLoaded={setBindersReady}
            />
          )}
          {item.quantity > 1 && (action === "remove" || bindersReady) && (
            <label className="collection-lot-transfer-quantity">
              Quantity (1 to {item.quantity.toLocaleString()})
              <input
                type="number"
                min={1}
                max={item.quantity}
                step={1}
                value={quantity}
                disabled={pending}
                aria-invalid={!quantityValid}
                aria-describedby={quantityValid ? undefined : quantityErrorId}
                onChange={(event) => setQuantity(event.currentTarget.value)}
              />
            </label>
          )}
          {!quantityValid && (
            <p id={quantityErrorId} className="collection-retirement-dialog-error" role="alert">
              Enter a whole number from 1 to {item.quantity.toLocaleString()}.
            </p>
          )}
          {failure && (
            <p className="collection-retirement-dialog-error" role="alert">
              {failure.message}
            </p>
          )}
          {pending && <p role="status">{pendingText}</p>}
        </div>
        <div className="collection-retirement-dialog-actions">
          <button type="button" className="secondary-button" ref={cancel} aria-disabled={pending} onClick={close}>
            Cancel
          </button>
          {failure?.reload ? (
            <button type="button" className="primary-button" onClick={onReload}>
              Reload binder
            </button>
          ) : (
            <button type="submit" className="primary-button" disabled={!ready || pending}>
              {verb}
            </button>
          )}
        </div>
      </form>
    </dialog>
  );
}
