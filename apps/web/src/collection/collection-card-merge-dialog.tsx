import {
  type NamedCollectionLotMergePreview,
  type NamedCollectionLotMergeResponse,
  namedCollectionLotMergePreviewSchema,
  namedCollectionLotMergeResponseSchema,
} from "@mtg-tool/shared";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { ApiError, parseWire, readApiJson, writeApiJson } from "../api/client.js";
import { useBackdropDismiss } from "../shared/backdrop-dismiss.js";
import { containFocus, lockPageScroll } from "../shared/modal-focus.js";
import type { MergeTarget } from "./collection-merge-dialog.js";
import "./collection-retirement.css";

type Step =
  | { kind: "loading" }
  | { kind: "ready"; preview: NamedCollectionLotMergePreview }
  | { kind: "empty" }
  | { kind: "error"; message: string; action: "review" | "refresh" | "close" };

function count(value: number, singular: string, plural = `${singular}s`) {
  return `${value.toLocaleString()} ${value === 1 ? singular : plural}`;
}

function mergeUnavailable(error: unknown) {
  return error instanceof ApiError && error.code === "named-collection-upgrade-required";
}

/**
 * Confirms one merge of every eligible duplicate group in one binder and applies
 * that exact preview. The review token is echoed unchanged; a stale review is
 * never resubmitted automatically, because only a fresh preview can name the
 * current lots.
 */
export function CollectionCardMergeDialog({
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
  onMerged: (result: NamedCollectionLotMergeResponse) => void;
}) {
  const [step, setStep] = useState<Step>({ kind: "loading" });
  const [pending, setPending] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const request = useRef<AbortController | null>(null);
  const writing = useRef(false);
  const merged = useRef(false);
  const titleId = useId();
  const basePath = `/api/collection/named/collections/${encodeURIComponent(target.collectionId)}/merge-cards`;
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
        if (document.querySelector("dialog[open]")) return;
        if (!trigger?.isConnected || trigger.closest("[hidden], [inert]")) return;
        trigger.focus({ preventScroll: true });
      });
    };
  }, [target]);

  const loadPreview = useCallback(() => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setStep({ kind: "loading" });
    readApiJson<unknown>(`${basePath}/preview`, { signal: controller.signal })
      .then((body) => {
        if (controller.signal.aborted) return;
        const preview = parseWire(namedCollectionLotMergePreviewSchema, body);
        if (preview.collectionId !== target.collectionId) {
          setStep({
            kind: "error",
            message: "The merge preview did not match this binder. Refresh collections and try again.",
            action: "refresh",
          });
          return;
        }
        setStep(preview.groups.length === 0 ? { kind: "empty" } : { kind: "ready", preview });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setStep(
          mergeUnavailable(error)
            ? {
                kind: "error",
                message: "This binder store needs an update before duplicate cards can be merged.",
                action: "close",
              }
            : {
                kind: "error",
                message:
                  error instanceof ApiError && error.status === 404
                    ? "This binder is unavailable. Refresh collections and try again."
                    : "The duplicate cards could not be loaded. Refresh collections and try again.",
                action: "refresh",
              },
        );
      });
  }, [basePath, target.collectionId]);

  useEffect(() => {
    loadPreview();
    return () => request.current?.abort();
  }, [loadPreview]);

  useEffect(() => {
    if (step.kind !== "loading") cancel.current?.focus();
  }, [step.kind]);

  async function apply(preview: NamedCollectionLotMergePreview) {
    if (writing.current || pending || !writeToken) return;
    writing.current = true;
    setPending(true);
    onPendingChange(true);
    try {
      const result = parseWire(
        namedCollectionLotMergeResponseSchema,
        await writeApiJson<unknown>(`${basePath}/apply`, {
          method: "POST",
          body: preview.review,
          writeToken,
        }),
      );
      const copies = preview.groups.reduce((total, group) => total + group.quantity, 0);
      if (
        result.collectionId !== preview.collectionId ||
        result.mergedGroups !== preview.groups.length ||
        result.mergedCopies !== copies
      ) {
        throw new Error("The merge result did not match the review.");
      }
      merged.current = true;
      onMerged(result);
    } catch (error) {
      if (merged.current) return;
      const unavailable = mergeUnavailable(error);
      const stale = error instanceof ApiError && error.status === 409 && !unavailable;
      setStep({
        kind: "error",
        message: unavailable
          ? "This binder store needs an update before duplicate cards can be merged."
          : stale
            ? "The binder changed since it was reviewed. Review the merge again."
            : "The merge could not be confirmed. Refresh collections to check its result.",
        action: unavailable ? "close" : stale ? "review" : "refresh",
      });
    } finally {
      writing.current = false;
      setPending(false);
      onPendingChange(false);
    }
  }

  const preview = step.kind === "ready" ? step.preview : null;
  const copies = preview?.groups.reduce((total, group) => total + group.quantity, 0) ?? 0;
  const lots = preview?.groups.reduce((total, group) => total + group.lotCount, 0) ?? 0;
  return (
    <dialog
      ref={dialog}
      className="collection-retirement-dialog"
      aria-labelledby={titleId}
      aria-busy={pending || step.kind === "loading"}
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
        <h2 id={titleId}>Merge cards</h2>
      </header>
      <div className="collection-retirement-dialog-body">
        {step.kind === "loading" && <p role="status">Checking for duplicate cards…</p>}
        {step.kind === "empty" && (
          <p>
            No eligible cards in “{target.displayName}” can be merged. Groups whose average price cannot be stored
            exactly stay separate.
          </p>
        )}
        {step.kind === "error" && (
          <p className="collection-retirement-dialog-error" role="alert">
            {step.message}
          </p>
        )}
        {preview && (
          <>
            <p>
              This operation will merge eligible cards in “{preview.displayName}” that have the same properties. Copies
              with different purchase prices merge at their average price and keep the earliest acquisition date. Groups
              whose average price cannot be stored exactly stay separate. Misprinted, altered or signed copies are never
              merged.
            </p>
            <p>
              {count(lots, "entry", "entries")} become {count(preview.groups.length, "entry", "entries")};{" "}
              {count(copies, "card")} stay {count(copies, "card")}.
            </p>
          </>
        )}
        {pending && <p role="status">Merging cards…</p>}
      </div>
      <div className="collection-retirement-dialog-actions">
        <button type="button" ref={cancel} aria-disabled={pending} onClick={close}>
          Cancel
        </button>
        {step.kind === "error" && step.action === "review" && (
          <button type="button" onClick={loadPreview}>
            Review again
          </button>
        )}
        {step.kind === "error" && step.action === "refresh" && (
          <button type="button" onClick={onRefresh}>
            Refresh collections
          </button>
        )}
        {preview && (
          <button type="button" disabled={!writeToken || pending} onClick={() => void apply(preview)}>
            OK
          </button>
        )}
      </div>
    </dialog>
  );
}
