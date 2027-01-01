import {
  type NamedCollectionLotPriceResetMode,
  type NamedCollectionLotPriceResetPreview,
  type NamedCollectionLotPriceResetResponse,
  namedCollectionLotPriceResetPreviewSchema,
  namedCollectionLotPriceResetResponseSchema,
} from "@mtg-tool/shared";
import { useEffect, useId, useRef, useState } from "react";
import { ApiError, parseWire, writeApiJson } from "../api/client.js";
import { useBackdropDismiss } from "../shared/backdrop-dismiss.js";
import { formatMoney } from "../shared/formatting.js";
import { containFocus, lockPageScroll } from "../shared/modal-focus.js";
import type { MergeTarget } from "./collection-merge-dialog.js";
import "./collection-retirement.css";

type Step =
  | { kind: "loading" }
  | { kind: "ready"; preview: NamedCollectionLotPriceResetPreview }
  | { kind: "error"; message: string; action: "review" | "refresh" | "close" }
  | { kind: "done"; message: string };

function copyCount(value: number) {
  return `${value.toLocaleString()} ${value === 1 ? "copy" : "copies"}`;
}

export function priceResetNotice(copies: number) {
  return `Reset the paid price of ${copyCount(copies)}.`;
}

function resetUnavailable(error: unknown) {
  return error instanceof ApiError && error.code === "named-collection-upgrade-required";
}

/**
 * Reviews and applies one whole-binder paid-price reset. The review pins the
 * binder head and every computed price; changing modes reloads that mode and
 * ignores a late answer for the other one.
 */
export function CollectionPriceResetDialog({
  target,
  writeToken,
  onClose,
  onRefresh,
  onPendingChange,
  onReset,
}: {
  target: MergeTarget;
  writeToken: string;
  onClose: () => void;
  onRefresh: () => void;
  onPendingChange: (pending: boolean) => void;
  onReset: (result: NamedCollectionLotPriceResetResponse) => void;
}) {
  const [mode, setMode] = useState<NamedCollectionLotPriceResetMode>("today");
  const [attempt, setAttempt] = useState(0);
  const [step, setStep] = useState<Step>({ kind: "loading" });
  const [pending, setPending] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const request = useRef<AbortController | null>(null);
  const writing = useRef(false);
  const reset = useRef(false);
  const focused = useRef(false);
  const titleId = useId();
  const basePath = `/api/collection/named/collections/${encodeURIComponent(target.collectionId)}/reset-prices`;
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

  useEffect(() => {
    const controller = new AbortController();
    request.current = controller;
    setStep({ kind: "loading" });
    const requestedMode = mode;
    writeApiJson<unknown>(`${basePath}/preview`, {
      method: "POST",
      body: { mode: requestedMode },
      writeToken,
      signal: controller.signal,
    })
      .then((body) => {
        if (controller.signal.aborted) return;
        const preview = parseWire(namedCollectionLotPriceResetPreviewSchema, body);
        if (preview.mode !== requestedMode) {
          setStep({
            kind: "error",
            message: "The price preview did not match this mode. Refresh collections and try again.",
            action: "refresh",
          });
          return;
        }
        setStep({ kind: "ready", preview });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setStep(
          resetUnavailable(error)
            ? {
                kind: "error",
                message: "This binder store needs an update before paid prices can be reset.",
                action: "close",
              }
            : {
                kind: "error",
                message:
                  error instanceof ApiError && error.status === 404
                    ? "This binder is unavailable. Refresh collections and try again."
                    : "The paid prices could not be loaded. Refresh collections and try again.",
                action: "refresh",
              },
        );
      });
    return () => controller.abort();
  }, [attempt, basePath, mode, writeToken]);

  useEffect(() => {
    if (step.kind === "loading" || step.kind === "done" || focused.current) return;
    focused.current = true;
    cancel.current?.focus();
  }, [step.kind]);

  async function apply(preview: NamedCollectionLotPriceResetPreview) {
    if (writing.current || pending || !writeToken || preview.changedCopies === 0) return;
    writing.current = true;
    setPending(true);
    onPendingChange(true);
    try {
      const result = parseWire(
        namedCollectionLotPriceResetResponseSchema,
        await writeApiJson<unknown>(`${basePath}/apply`, {
          method: "POST",
          body: preview.review,
          writeToken,
        }),
      );
      if (
        result.collectionId !== target.collectionId ||
        result.changedCopies !== preview.changedCopies ||
        result.changedLots !== preview.changedLots
      ) {
        throw new Error("The price reset result did not match the review.");
      }
      reset.current = true;
      setStep({ kind: "done", message: priceResetNotice(preview.changedCopies) });
      onReset(result);
    } catch (error) {
      if (reset.current) return;
      const unavailable = resetUnavailable(error);
      const stale = error instanceof ApiError && error.status === 409 && !unavailable;
      setStep({
        kind: "error",
        message: unavailable
          ? "This binder store needs an update before paid prices can be reset."
          : stale
            ? "The binder or prices changed since they were reviewed. Review the reset again."
            : "The price reset could not be confirmed. Refresh collections to check its result.",
        action: unavailable ? "close" : stale ? "review" : "refresh",
      });
    } finally {
      writing.current = false;
      setPending(false);
      onPendingChange(false);
    }
  }

  const preview = step.kind === "ready" ? step.preview : null;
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
        <h2 id={titleId}>Reset paid prices</h2>
      </header>
      <div className="collection-retirement-dialog-body">
        <p>Changes what you paid for the cards in “{target.displayName}”. The cards themselves stay as they are.</p>
        <fieldset>
          <legend className="visually-hidden">Paid price</legend>
          <div>
            <label>
              <input
                type="radio"
                name={`${titleId}-mode`}
                value="today"
                checked={mode === "today"}
                disabled={pending}
                aria-describedby={`${titleId}-hint`}
                onChange={() => setMode("today")}
              />
              Use today's price
            </label>
            <div>
              <small id={`${titleId}-hint`}>Scryfall's daily price for that printing and finish.</small>
            </div>
          </div>
          <div>
            <label>
              <input
                type="radio"
                name={`${titleId}-mode`}
                value="clear"
                checked={mode === "clear"}
                disabled={pending}
                onChange={() => setMode("clear")}
              />
              Leave the paid price empty
            </label>
          </div>
        </fieldset>
        {step.kind === "loading" && <p role="status">Checking paid prices…</p>}
        {step.kind === "error" && (
          <p className="collection-retirement-dialog-error" role="alert">
            {step.message}
          </p>
        )}
        {step.kind === "done" && <p role="status">{step.message}</p>}
        {preview &&
          (preview.changedCopies === 0 ? (
            <p>Nothing to change.</p>
          ) : (
            <>
              <p>{copyCount(preview.changedCopies)} will change.</p>
              {mode === "today" && preview.withoutPriceCopies > 0 && (
                <p>
                  {preview.withoutPriceCopies === 1
                    ? "1 copy has no known price today and stays as it is."
                    : `${preview.withoutPriceCopies.toLocaleString()} copies have no known price today and stay as they are.`}
                </p>
              )}
              {preview.alreadySameCopies > 0 && (
                <p>
                  {preview.alreadySameCopies === 1
                    ? "1 copy already matches."
                    : `${preview.alreadySameCopies.toLocaleString()} copies already match.`}
                </p>
              )}
              {preview.totalBefore !== null && preview.totalAfter !== null && (
                <p>
                  {mode === "clear"
                    ? `Paid in total: ${formatMoney(preview.totalBefore, "USD")} → nothing`
                    : `Paid in total: ${formatMoney(preview.totalBefore, "USD")} → ${formatMoney(preview.totalAfter, "USD")}`}
                </p>
              )}
            </>
          ))}
      </div>
      <div className="collection-retirement-dialog-actions">
        <button type="button" ref={cancel} aria-disabled={pending} onClick={close}>
          Cancel
        </button>
        {step.kind === "error" && step.action === "review" && (
          <button type="button" onClick={() => setAttempt((current) => current + 1)}>
            Review again
          </button>
        )}
        {step.kind === "error" && step.action === "refresh" && (
          <button type="button" onClick={onRefresh}>
            Refresh collections
          </button>
        )}
        {preview && (
          <button
            type="button"
            className="primary-button"
            disabled={!writeToken || pending || preview.changedCopies === 0}
            onClick={() => void apply(preview)}
          >
            {pending ? "Resetting…" : "Reset prices"}
          </button>
        )}
      </div>
    </dialog>
  );
}
