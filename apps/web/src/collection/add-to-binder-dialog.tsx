import {
  type CollectionCondition,
  collectionConditionSchema,
  type Finish,
  namedCollectionCardAddResponseSchema,
} from "@mtg-tool/shared";
import { useEffect, useId, useRef, useState } from "react";
import { parseWire, writeApiJson } from "../api/client.js";
import { requestedOrPreferredFinish } from "../printing-groups.js";
import { BinderPicker } from "../shared/binder-picker.js";
import { finishLabel, formatCondition, languageName } from "../shared/formatting.js";
import { SheetActions, SheetDialog } from "../shared/sheet.js";
import { BinderDialog } from "./binder-dialog.js";
import { readOtherBinders } from "./binder-choice.js";
import { notifyCollectionPublicationChanged } from "./collection-publication-signal.js";

const MAX_QUANTITY = 1_000_000;

export type AddToBinderCard = {
  cardName: string;
  printingId: string;
  finish: Finish;
  finishes?: Finish[];
  setCode: string;
  collectorNumber: string;
  language?: string;
};

export type AddToBinderResult = {
  quantity: number;
  binderName: string;
  collectionId: string;
  snapshotId: string;
};

/** Adds copies of one exact printing and finish to a binder, as Got it does for a wished card. */
export function AddToBinderDialog({
  card,
  writeToken,
  onClose,
  onDone,
}: {
  card: AddToBinderCard;
  writeToken: string;
  onClose: () => void;
  onDone: (result: AddToBinderResult) => void;
}) {
  const [binders, setBinders] = useState<Awaited<ReturnType<typeof readOtherBinders>> | null>(null);
  const [loadError, setLoadError] = useState("");
  const [reloadKey, setReloadKey] = useState(0);
  const [selected, setSelected] = useState("");
  const [quantity, setQuantity] = useState("1");
  const [condition, setCondition] = useState<CollectionCondition>("near_mint");
  const finishes = card.finishes ?? [];
  const [finish, setFinish] = useState<Finish>(
    () =>
      requestedOrPreferredFinish(
        finishes.map((value) => ({ finish: value })),
        card.finish,
      ) ?? card.finish,
  );
  const [creating, setCreating] = useState(false);
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState("");
  const writing = useRef(false);
  const quantityErrorId = useId();
  const target = binders?.find((binder) => binder.id === selected);
  const count = Number(quantity);
  const quantityValid = /^\d+$/u.test(quantity) && count >= 1 && count <= MAX_QUANTITY;
  const ready = quantityValid && Boolean(target) && !pending;
  const close = () => {
    if (!writing.current) onClose();
  };
  const subtitle = [
    `${card.setCode.toUpperCase()} #${card.collectorNumber}`,
    finishLabel(finish),
    ...(card.language ? [languageName(card.language)] : []),
  ].join(" · ");

  useEffect(() => {
    const controller = new AbortController();
    readOtherBinders("", controller.signal)
      .then((others) => {
        if (controller.signal.aborted) return;
        setBinders(others);
        setLoadError("");
      })
      .catch(() => {
        if (!controller.signal.aborted) setLoadError("The binders could not be loaded. Please try again.");
      });
    return () => controller.abort();
  }, [reloadKey]);

  const submit = async () => {
    if (writing.current || !ready) return;
    writing.current = true;
    setPending(true);
    setFailure("");
    try {
      const result = parseWire(
        namedCollectionCardAddResponseSchema,
        await writeApiJson(`/api/collection/named/collections/${encodeURIComponent(target!.id)}/cards`, {
          method: "POST",
          writeToken,
          body: {
            expectedActiveSnapshotId: target!.activeSnapshotId,
            printingId: card.printingId,
            finish,
            quantity: count,
            condition,
            ...(card.language ? { language: card.language } : {}),
          },
        }),
      );
      onDone({
        quantity: count,
        binderName: target!.displayName,
        collectionId: result.collectionId,
        snapshotId: result.snapshotId,
      });
    } catch (error) {
      setFailure((error as Error).message || "The change could not be saved.");
      setReloadKey((current) => current + 1);
    } finally {
      writing.current = false;
      setPending(false);
    }
  };

  return (
    <SheetDialog
      title={`Add ${card.cardName}`}
      subtitle={subtitle}
      className="add-to-binder-dialog"
      onClose={close}
      busy={pending}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        {!binders && !loadError && (
          <p className="sheet-body" role="status">
            Loading binders…
          </p>
        )}
        {binders && (
          <BinderPicker
            binders={binders}
            selected={selected}
            disabled={pending}
            onSelect={setSelected}
            onNew={() => setCreating(true)}
            emptyMessage="No binder yet. Use + to make one."
          />
        )}
        {loadError && (
          <p className="sheet-error" role="alert">
            {loadError}
          </p>
        )}
        <label className="sheet-field">
          Quantity
          <input
            type="number"
            min={1}
            max={MAX_QUANTITY}
            step={1}
            value={quantity}
            disabled={pending}
            aria-invalid={!quantityValid}
            aria-describedby={quantityValid ? undefined : quantityErrorId}
            onChange={(event) => setQuantity(event.currentTarget.value)}
          />
        </label>
        {!quantityValid && (
          <p id={quantityErrorId} className="sheet-error" role="alert">
            Enter a whole number from 1 to {MAX_QUANTITY.toLocaleString()}.
          </p>
        )}
        {finishes.length > 1 && (
          <label className="sheet-field">
            Finish
            <select
              value={finish}
              disabled={pending}
              onChange={(event) => setFinish(event.currentTarget.value as Finish)}
            >
              {finishes.map((option) => (
                <option key={option} value={option}>
                  {finishLabel(option)}
                </option>
              ))}
            </select>
          </label>
        )}
        <label className="sheet-field">
          Condition
          <select
            value={condition}
            disabled={pending}
            onChange={(event) => setCondition(event.currentTarget.value as CollectionCondition)}
          >
            {collectionConditionSchema.options.map((option) => (
              <option key={option} value={option}>
                {formatCondition(option)}
              </option>
            ))}
          </select>
        </label>
        {failure && (
          <p className="sheet-error" role="alert">
            {failure}
          </p>
        )}
        <SheetActions>
          <button type="button" className="sheet-text-button" disabled={pending} onClick={close}>
            Cancel
          </button>
          <button type="submit" className="sheet-primary" disabled={!ready}>
            {pending ? "Adding…" : "Add to binder"}
          </button>
        </SheetActions>
      </form>
      {creating && (
        <BinderDialog
          writeToken={writeToken}
          onCancel={() => setCreating(false)}
          onSaved={(collectionId) => {
            setCreating(false);
            setSelected(collectionId);
            setReloadKey((current) => current + 1);
            notifyCollectionPublicationChanged();
          }}
        />
      )}
    </SheetDialog>
  );
}
