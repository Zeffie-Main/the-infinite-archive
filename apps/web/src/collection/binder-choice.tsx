import { namedCollectionOverviewSchema } from "@mtg-tool/shared";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { parseWire, readApiJson } from "../api/client.js";
import { BinderPicker } from "../shared/binder-picker.js";
import { BinderDialog } from "./binder-dialog.js";
import { notifyCollectionPublicationChanged } from "./collection-publication-signal.js";
import "./collection-retirement.css";

/** The binders a card can go to, with the head each one has now. */
export async function readOtherBinders(collectionId: string, signal: AbortSignal) {
  const overview = parseWire(
    namedCollectionOverviewSchema,
    await readApiJson("/api/collection/named/collections", { signal }),
  );
  if (overview.state !== "available") throw new Error("Binders are unavailable.");
  return overview.collections.flatMap((binder) =>
    binder.collectionId === collectionId || binder.activeSnapshotId === null
      ? []
      : [{ ...binder, id: binder.collectionId, activeSnapshotId: binder.activeSnapshotId }],
  );
}

export type OtherBinder = Awaited<ReturnType<typeof readOtherBinders>>[number];

/**
 * The binder choice shared by the binder card dialogs: loads the other binders,
 * lets the user pick one or create one on the spot, and reports the target.
 */
export function BinderChoice({
  collectionId,
  writeToken,
  disabled = false,
  onSelect,
  onLoaded,
}: {
  collectionId: string;
  writeToken: string;
  disabled?: boolean;
  onSelect: (binder: OtherBinder | undefined) => void;
  onLoaded?: (loaded: boolean) => void;
}) {
  const [binders, setBinders] = useState<OtherBinder[] | null>(null);
  const [selected, setSelected] = useState("");
  const [creating, setCreating] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const [pendingSelect, setPendingSelect] = useState("");
  const [loadFailure, setLoadFailure] = useState(false);
  const onSelectRef = useRef(onSelect);
  onSelectRef.current = onSelect;
  const onLoadedRef = useRef(onLoaded);
  onLoadedRef.current = onLoaded;

  useEffect(() => {
    const controller = new AbortController();
    setBinders(null);
    setLoadFailure(false);
    readOtherBinders(collectionId, controller.signal)
      .then((others) => {
        if (controller.signal.aborted) return;
        setBinders(others);
      })
      .catch(() => {
        if (!controller.signal.aborted) setLoadFailure(true);
      });
    return () => controller.abort();
  }, [collectionId, reloadKey]);

  useEffect(() => {
    onLoadedRef.current?.(binders !== null && !loadFailure);
  }, [binders, loadFailure]);

  useEffect(() => {
    if (!binders || !pendingSelect) return;
    const found = binders.find((binder) => binder.id === pendingSelect);
    if (!found) return;
    setPendingSelect("");
    onSelectRef.current(found);
  }, [binders, pendingSelect]);

  const choose = (id: string) => {
    setSelected(id);
    onSelectRef.current(binders?.find((binder) => binder.id === id));
  };

  return (
    <>
      {!binders && !loadFailure && <p role="status">Loading binders…</p>}
      {loadFailure && (
        <p className="collection-retirement-dialog-error" role="alert">
          The binders could not be loaded. Please try again.
        </p>
      )}
      {binders && (
        <BinderPicker
          binders={binders}
          selected={selected}
          disabled={disabled}
          onSelect={choose}
          onNew={() => setCreating(true)}
          emptyMessage="No binder yet. Use + to make one."
        />
      )}
      {creating &&
        createPortal(
          <BinderDialog
            writeToken={writeToken}
            onCancel={() => setCreating(false)}
            onSaved={(createdId) => {
              setCreating(false);
              setLoadFailure(false);
              setSelected(createdId);
              setPendingSelect(createdId);
              setReloadKey((current) => current + 1);
              notifyCollectionPublicationChanged();
            }}
          />,
          document.body,
        )}
    </>
  );
}
