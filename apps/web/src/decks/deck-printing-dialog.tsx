import type { DeckEntry, DeckPrintingOption, Finish } from "@mtg-tool/shared";
import { useRef } from "react";
import { useDialogFocusTrap } from "./dialog-focus.js";
import { PrintingPicker } from "./printing-picker.js";

/** The deck screen's thin shell for the one shared printing menu. */
export function DeckPrintingDialog({
  entry,
  currentFinish,
  currentPrintingId,
  counts,
  unassignedQuantity,
  onSaveQuantity,
  onClose,
}: {
  entry: DeckEntry;
  currentFinish?: Finish;
  currentPrintingId?: string;
  counts?: { counts: Map<string, number>; unassigned: number };
  unassignedQuantity?: number;
  onSaveQuantity: (
    changes: { option: DeckPrintingOption; quantity: number }[],
    current?: DeckPrintingOption,
  ) => Promise<string>;
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLElement>(null);
  const closeRef = useRef<(() => void) | null>(null);
  const requestClose = () => closeRef.current?.();
  const oracleId = entry.identity.state === "known" ? entry.identity.oracleId : "";
  useDialogFocusTrap(dialogRef, true, requestClose, {
    returnFocus: () => document.querySelector<HTMLElement>(`[data-entry-id="${entry.entryId}"]`),
    lockBodyScroll: true,
  });
  return oracleId ? (
    <PrintingPicker
      cardName={entry.name}
      oracleId={oracleId}
      currentPrintingId={currentPrintingId}
      currentFinish={currentFinish}
      counts={counts}
      unassignedQuantity={unassignedQuantity}
      onSaveQuantity={onSaveQuantity}
      onClose={onClose}
      closeRef={closeRef}
      boxRef={dialogRef}
    />
  ) : (
    <p role="alert">This card has no resolved Oracle identity, so printings cannot be changed.</p>
  );
}
