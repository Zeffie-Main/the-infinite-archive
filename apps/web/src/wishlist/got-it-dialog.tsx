import type { DeckPrintingOption, WishlistItem, WishlistResponse } from "@mtg-tool/shared";
import { useEffect, useId, useRef, useState } from "react";
import { BinderDialog } from "../collection/binder-dialog.js";
import { readOtherBinders } from "../collection/binder-choice.js";
import { notifyCollectionPublicationChanged } from "../collection/collection-publication-signal.js";
import { useDialogFocusTrap } from "../decks/dialog-focus.js";
import { PrintingPicker } from "../decks/printing-picker.js";
import { BinderPicker } from "../shared/binder-picker.js";
import { SheetActions, SheetDialog } from "../shared/sheet.js";
import { printingSummary } from "./wishlist-model.js";
import type { WishlistSession } from "./wishlist-session.js";

type GotItChoice = {
  printingId: string;
  finish: NonNullable<WishlistItem["finish"]>;
  label?: { setCode: string; collectorNumber: string };
};

export type GotItResult = { quantity: number; binderName: string; removed: boolean };

function GotItPrintingDialog({
  item,
  onChoose,
  onClose,
}: {
  item: WishlistItem;
  onChoose: (choice: GotItChoice) => void;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLElement>(null);
  const close = useRef<(() => void) | null>(null);
  const chosen = useRef(false);
  const [opener] = useState(() => document.activeElement);
  useDialogFocusTrap(dialog, true, () => close.current?.(), {
    returnFocus: () =>
      opener instanceof HTMLElement && opener.isConnected
        ? opener
        : document.querySelector<HTMLElement>(`.wishlist-page [data-entry-id="${item.itemId}"]`),
    lockBodyScroll: true,
  });
  const choose = (option: DeckPrintingOption) => {
    if (option.finish === null) return Promise.resolve("Choose a printing with a finish.");
    chosen.current = true;
    onChoose({
      printingId: option.printingId,
      finish: option.finish,
      label: { setCode: option.setCode, collectorNumber: option.collectorNumber },
    });
    return Promise.resolve("");
  };
  return (
    <PrintingPicker
      cardName={item.name}
      oracleId={item.oracleId}
      currentPrintingId={item.printingId ?? undefined}
      currentFinish={item.finish ?? undefined}
      dialogLabel="Which printing did you get?"
      onChoose={choose}
      onClose={() => {
        if (!chosen.current) onClose();
      }}
      closeRef={close}
      boxRef={dialog}
    />
  );
}

function GotItBinderDialog({
  item,
  subtitle,
  choice,
  note,
  session,
  onClose,
  onDone,
}: {
  item: WishlistItem;
  subtitle: string;
  choice: GotItChoice;
  note: string;
  session: WishlistSession;
  onClose: () => void;
  onDone: (result: GotItResult) => void;
}) {
  const [binders, setBinders] = useState<Awaited<ReturnType<typeof readOtherBinders>> | null>(null);
  const [loadError, setLoadError] = useState("");
  const [reloadKey, setReloadKey] = useState(0);
  const [selected, setSelected] = useState("");
  const [quantity, setQuantity] = useState("1");
  const [creating, setCreating] = useState(false);
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState("");
  const writing = useRef(false);
  const quantityErrorId = useId();
  const target = binders?.find((binder) => binder.id === selected);
  const count = item.quantity > 1 ? Number(quantity) : 1;
  const quantityValid = item.quantity === 1 || (/^\d+$/u.test(quantity) && count >= 1 && count <= item.quantity);
  const ready = quantityValid && Boolean(target) && !pending;
  const close = () => {
    if (!writing.current) onClose();
  };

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
      if (session.state.drafts[item.itemId]) await session.saveNote(item.itemId);
      const problem = await session.gotItem(item.itemId, {
        quantity: count,
        printingId: choice.printingId,
        finish: choice.finish,
        binder: { collectionId: target!.id, expectedActiveSnapshotId: target!.activeSnapshotId },
      });
      if (problem) {
        setFailure(problem);
        setReloadKey((current) => current + 1);
        return;
      }
      const removed = !session.state.list?.items.some((entry) => entry.itemId === item.itemId);
      onDone({ quantity: count, binderName: target!.displayName, removed });
    } catch (error) {
      setFailure((error as Error).message || "The change could not be saved.");
    } finally {
      writing.current = false;
      setPending(false);
    }
  };

  return (
    <SheetDialog title={`Got ${item.name}`} subtitle={subtitle} onClose={close} busy={pending}>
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
        {item.quantity > 1 && (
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
        {count === item.quantity && note && <p className="sheet-body">Its note goes with it.</p>}
        {failure && (
          <p className="sheet-error" role="alert">
            {failure}
          </p>
        )}
        <SheetActions>
          <button type="button" className="sheet-text-button" disabled={pending} onClick={close}>
            Cancel
          </button>
          <button type="submit" className="sheet-primary" disabled={!ready || pending}>
            {pending ? "Adding…" : "Add to binder"}
          </button>
        </SheetActions>
      </form>
      {creating && (
        <BinderDialog
          writeToken={session.writeToken}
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

/** Picks an exact printing when the entry has none, then moves copies into a binder. */
export function WishlistGotItDialog({
  item,
  labels,
  note,
  session,
  onClose,
  onDone,
}: {
  item: WishlistItem;
  labels: WishlistResponse["printingLabels"];
  note: string;
  session: WishlistSession;
  onClose: () => void;
  onDone: (result: GotItResult) => void;
}) {
  const [choice, setChoice] = useState<GotItChoice | null>(() =>
    item.printingId !== null && item.finish !== null ? { printingId: item.printingId, finish: item.finish } : null,
  );
  if (!choice) return <GotItPrintingDialog item={item} onChoose={setChoice} onClose={onClose} />;
  const subtitle = printingSummary(
    { ...item, printingId: choice.printingId, finish: choice.finish },
    choice.label ? { ...labels, [choice.printingId]: choice.label } : labels,
  );
  return (
    <GotItBinderDialog
      item={item}
      subtitle={subtitle}
      choice={choice}
      note={note}
      session={session}
      onClose={onClose}
      onDone={onDone}
    />
  );
}
