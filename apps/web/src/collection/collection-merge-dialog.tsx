import {
  type NamedCollectionMergeRequest,
  type NamedCollectionMergeResponse,
  namedCollectionMergeRequestSchema,
  namedCollectionMergeResponseSchema,
  namedCollectionOverviewSchema,
} from "@mtg-tool/shared";
import { useEffect, useId, useRef, useState } from "react";
import { ApiError, parseWire, readApiJson, writeApiJson } from "../api/client.js";
import { useBackdropDismiss } from "../shared/backdrop-dismiss.js";
import { BinderPicker, type BinderPickerOption } from "../shared/binder-picker.js";
import { containFocus, lockPageScroll } from "../shared/modal-focus.js";
import "./collection-retirement.css";

export type MergeTarget = {
  collectionId: string;
  displayName: string;
  trigger: HTMLElement | null;
};

type Step =
  | { kind: "loading" }
  | { kind: "choose"; binders: BinderPickerOption[] }
  | { kind: "previewing" }
  | { kind: "confirm"; review: NamedCollectionMergeRequest }
  | { kind: "error"; message: string; refresh?: boolean };

const mergePath = "/api/collection/named/merge";
const emptyMessage = "This binder is empty. Use Delete to remove it.";

export function CollectionMergeDialog({
  target,
  writeToken,
  onClose,
  onRefresh,
  onPendingChange,
  onMerged,
}: {
  target: MergeTarget;
  writeToken: string;
  onClose: () => void;
  onRefresh: () => void;
  onPendingChange: (pending: boolean) => void;
  onMerged: (result: NamedCollectionMergeResponse) => void;
}) {
  const [step, setStep] = useState<Step>({ kind: "loading" });
  const [pending, setPending] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const request = useRef<AbortController | null>(null);
  const writing = useRef(false);
  const merged = useRef(false);
  const titleId = useId();
  const close = () => {
    if (!writing.current) onClose();
  };
  const backdrop = useBackdropDismiss(close, !pending);

  useEffect(() => {
    const element = dialog.current;
    if (!element) return;
    const restore = lockPageScroll();
    element.showModal();
    return () => {
      request.current?.abort();
      element.close();
      restore();
      const { trigger } = target;
      window.requestAnimationFrame(() => {
        if (merged.current || document.querySelector("dialog[open]")) return;
        if (!trigger?.isConnected || trigger.closest("[hidden], [inert]")) return;
        trigger.focus({ preventScroll: true });
      });
    };
  }, [target]);

  useEffect(() => {
    if (step.kind !== "choose") cancel.current?.focus();
  }, [step.kind]);

  useEffect(() => {
    const controller = new AbortController();
    request.current = controller;
    readApiJson("/api/collection/named/collections", { signal: controller.signal })
      .then((body) => {
        if (controller.signal.aborted) return;
        const overview = parseWire(namedCollectionOverviewSchema, body);
        const source =
          overview.state === "available"
            ? overview.collections.find((binder) => binder.collectionId === target.collectionId)
            : undefined;
        if (!source || overview.state !== "available") {
          setStep({
            kind: "error",
            message: "This binder is unavailable. Refresh collections and try again.",
            refresh: true,
          });
          return;
        }
        if (source.totalQuantity === 0) {
          setStep({ kind: "error", message: emptyMessage });
          return;
        }
        const binders = overview.collections
          .filter((binder) => binder.collectionId !== target.collectionId && binder.activeSnapshotId !== null)
          .map(({ collectionId: id, displayName, accentColor, totalQuantity }) => ({
            id,
            displayName,
            accentColor,
            totalQuantity,
          }));
        if (binders.length === 0) {
          setStep({ kind: "error", message: "There are no other binders to merge into." });
          return;
        }
        setStep({ kind: "choose", binders });
      })
      .catch(() => {
        if (!controller.signal.aborted)
          setStep({ kind: "error", message: "The destination binders could not be loaded. Please try again." });
      });
    return () => controller.abort();
  }, [target.collectionId]);

  async function select(destinationId: string) {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setStep({ kind: "previewing" });
    try {
      const review = parseWire(
        namedCollectionMergeRequestSchema,
        await readApiJson(`${mergePath}/preview`, {
          params: { sourceId: target.collectionId, destinationId },
          signal: controller.signal,
        }),
      );
      if (controller.signal.aborted) return;
      if (review.sourceId !== target.collectionId || review.destinationId !== destinationId)
        throw new Error("The merge preview did not match the selected binders.");
      setStep({ kind: "confirm", review });
    } catch (error) {
      if (controller.signal.aborted) return;
      const empty = error instanceof ApiError && error.code === "named-collection-merge-empty-source";
      setStep({
        kind: "error",
        message: empty ? emptyMessage : "The merge preview could not be loaded. Refresh collections and try again.",
        refresh: !empty,
      });
    }
  }

  async function confirm(review: NamedCollectionMergeRequest) {
    if (writing.current || !writeToken) return;
    writing.current = true;
    setPending(true);
    onPendingChange(true);
    try {
      const result = parseWire(
        namedCollectionMergeResponseSchema,
        await writeApiJson(`${mergePath}/apply`, { method: "POST", body: review, writeToken }),
      );
      if (
        result.sourceId !== review.sourceId ||
        result.destinationId !== review.destinationId ||
        result.destinationSnapshotId === review.destinationActiveSnapshotId ||
        result.movedLots !== review.sourceLotCount ||
        result.movedCopies !== review.sourceCopyCount
      ) {
        throw new Error("The merge result did not match the review.");
      }
      merged.current = true;
      onMerged(result);
    } catch (error) {
      setStep({
        kind: "error",
        message:
          error instanceof ApiError && (error.status === 409 || error.status === 404)
            ? "The reviewed binders have changed. Refresh collections and review the merge again."
            : "The merge could not be confirmed. Refresh collections to check its result.",
        refresh: true,
      });
    } finally {
      writing.current = false;
      setPending(false);
      onPendingChange(false);
    }
  }

  const review = step.kind === "confirm" ? step.review : null;
  return (
    <dialog
      ref={dialog}
      className="collection-retirement-dialog"
      aria-labelledby={titleId}
      aria-busy={pending || step.kind === "loading" || step.kind === "previewing"}
      onCancel={(event) => {
        event.preventDefault();
        close();
      }}
      {...backdrop}
      onKeyDown={(event) => {
        if (event.key === "Escape") event.stopPropagation();
        containFocus(event.currentTarget, event);
      }}
    >
      <header className="collection-retirement-dialog-head">
        <h2 id={titleId}>
          {review
            ? `Merge “${review.sourceDisplayName}” into “${review.destinationDisplayName}”?`
            : `Merge “${target.displayName}” with`}
        </h2>
      </header>
      <div className="collection-retirement-dialog-body">
        {step.kind === "choose" && <BinderPicker binders={step.binders} onSelect={(id) => void select(id)} />}
        {step.kind === "loading" && <p role="status">Loading destination binders…</p>}
        {step.kind === "previewing" && <p role="status">Checking the binders…</p>}
        {step.kind === "error" && (
          <p className="collection-retirement-dialog-error" role="alert">
            {step.message}
          </p>
        )}
        {review && (
          <p>
            Move {review.sourceCopyCount.toLocaleString()} {review.sourceCopyCount === 1 ? "card" : "cards"}. The source
            binder will be removed.
          </p>
        )}
        {pending && <p role="status">Merging binders…</p>}
      </div>
      <div className="collection-retirement-dialog-actions">
        <button type="button" ref={cancel} aria-disabled={pending} onClick={close}>
          Cancel
        </button>
        {step.kind === "error" && step.refresh && (
          <button type="button" onClick={onRefresh}>
            Refresh collections
          </button>
        )}
        {review && (
          <button type="button" disabled={!writeToken || pending} onClick={() => void confirm(review)}>
            Merge
          </button>
        )}
      </div>
    </dialog>
  );
}
