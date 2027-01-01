import {
  type NamedCollectionDeletion,
  type NamedCollectionRetireRequest,
  namedCollectionRetireRequestSchema,
  namedCollectionRetireResponseSchema,
} from "@mtg-tool/shared";
import { useCallback, useEffect, useRef, useState } from "react";
import { readApiJson } from "../api/client.js";
import { removeBinderPresentation } from "../shared/binder-presentation.js";

// A binder delete is one instant, non-recoverable write. The controller owns the
// confirmation and the non-abortable request; it keeps no undo receipt or notice.
export type RetirementTarget = {
  collectionId: string;
  displayName: string;
  activeSnapshotId: string | null;
  copyCount: number;
  /** What the server will release before retiring; null when the store cannot report it. */
  deletion: NamedCollectionDeletion | null;
  /** The tile or three-dots control that opened the confirmation. */
  trigger: HTMLElement | null;
};

export type RetirementConfirmation = {
  target: RetirementTarget;
  busy: boolean;
  error: string;
  needsRefresh: boolean;
};

const UNCONFIRMED_RETIRE = "The local service did not confirm the delete. Refresh the collection before trying again.";
const MISMATCHED_RETIRE =
  "The local service confirmed a different collection than the one you deleted. Refresh the collection before trying again.";

// Requests carry only the reviewed label/head/moved-copy count. The UUID is fixed
// in the path, timestamps stay server-owned, and no source namespace is sent.
export function retirementRequestBody(target: RetirementTarget): NamedCollectionRetireRequest {
  return namedCollectionRetireRequestSchema.parse({
    expectedDisplayName: target.displayName,
    expectedActiveSnapshotId: target.activeSnapshotId,
    expectedRelocatedCopies: target.deletion?.relocatedCopies ?? 0,
  });
}

export function parseRetirementAcknowledgement(
  raw: unknown,
  target: RetirementTarget,
): { retiredAt: string } | { error: string } {
  const parsed = namedCollectionRetireResponseSchema.safeParse(raw);
  if (!parsed.success) return { error: UNCONFIRMED_RETIRE };
  let expectedName: string;
  try {
    expectedName = retirementRequestBody(target).expectedDisplayName;
  } catch {
    return { error: UNCONFIRMED_RETIRE };
  }
  if (parsed.data.collectionId !== target.collectionId || parsed.data.displayName !== expectedName) {
    return { error: MISMATCHED_RETIRE };
  }
  return { retiredAt: parsed.data.retiredAt };
}

type LifecycleWriteError = Error & { status?: number; code?: string };

export function isRefreshRecommended(error: unknown): boolean {
  const status = (error as { status?: unknown } | null)?.status;
  const code = (error as { code?: unknown } | null)?.code;
  return (
    status === 0 ||
    (typeof status === "number" && status >= 500) ||
    code === "named-collection-stale-head" ||
    code === "named-collection-relocation-stale" ||
    code === "named-collection-name-stale" ||
    code === "named-collection-already-retired" ||
    code === "named-collection-not-found"
  );
}

function retirementErrorMessage(error: unknown): string {
  switch ((error as { code?: unknown } | null)?.code) {
    case "named-collection-name-stale":
    case "named-collection-stale-head":
    case "named-collection-relocation-stale":
      return "This collection changed since you reviewed it. Refresh and try again.";
    case "named-collection-already-retired":
      return "This collection is already deleted. Refresh to see the current collections.";
    case "named-collection-not-found":
      return "This collection no longer exists. Refresh the collections list.";
    default:
      return error instanceof Error && error.message ? error.message : "Could not delete the collection.";
  }
}

// The shared browser client does not expose an error code, but the delete needs
// the server's typed stale/conflict answer. The request deliberately takes no
// AbortSignal: a dispatched delete may be hidden by navigation but never cancelled.
async function writeLifecycleJson(path: string, body: unknown, writeToken: string): Promise<unknown> {
  const send = (token: string) =>
    fetch(path, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-mtg-tool-write-token": token,
      },
      body: JSON.stringify(body),
    });
  let response = await send(writeToken);
  if (response.status === 403) {
    const denied = (await response
      .clone()
      .json()
      .catch(() => null)) as { error?: unknown } | null;
    if (denied?.error === "Current local write token required") {
      try {
        const health = await readApiJson<{ writeToken?: unknown }>("/api/health");
        if (typeof health.writeToken === "string" && health.writeToken && health.writeToken !== writeToken) {
          response = await send(health.writeToken);
        }
      } catch {
        // Preserve the original 403 response for the normal error path.
      }
    }
  }
  if (!response.ok) {
    const payload = (await response.json().catch(() => null)) as { error?: unknown; code?: unknown } | null;
    const error = new Error(
      typeof payload?.error === "string" && payload.error ? payload.error : `Request failed (${response.status})`,
    ) as LifecycleWriteError;
    error.status = response.status;
    if (typeof payload?.code === "string") error.code = payload.code;
    throw error;
  }
  return await response.json();
}

function ownerKeyOf(target: RetirementTarget): string {
  return `named-${target.collectionId}`;
}

export type CollectionRetirementController = {
  confirmation: RetirementConfirmation | null;
  pending: boolean;
  error: string;
  open: (target: RetirementTarget) => void;
  close: () => void;
  confirm: () => void;
  refreshAfterProblem: () => void;
  dismissError: () => void;
};

export function useCollectionRetirementController({
  writeToken,
  currentOwnerKey,
  onPublicationSettled,
  onRetired,
}: {
  writeToken: string;
  currentOwnerKey: string | null;
  /** Invalidate overview, detail, physical/export targets on every settled write. */
  onPublicationSettled: () => void;
  /** Called only after a strict matching acknowledgement, guarded by route owner. */
  onRetired: (target: RetirementTarget) => void;
}): CollectionRetirementController {
  const [confirmation, setConfirmation] = useState<RetirementConfirmation | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  // Synchronous ownership: busy state paints a tick later, so a fast second
  // submit must be stopped by this ref, including while the dialog is hidden.
  const pendingRef = useRef(false);
  const confirmationRef = useRef<RetirementConfirmation | null>(null);
  const ownerKeyRef = useRef(currentOwnerKey);
  ownerKeyRef.current = currentOwnerKey;
  const settledRef = useRef(onPublicationSettled);
  settledRef.current = onPublicationSettled;
  const retiredRef = useRef(onRetired);
  retiredRef.current = onRetired;

  // Navigating away hides the modal even while the POST remains locked.
  useEffect(() => {
    const open = confirmationRef.current;
    if (!open || currentOwnerKey === ownerKeyOf(open.target)) return;
    confirmationRef.current = null;
    setConfirmation(null);
  }, [currentOwnerKey]);

  const showConfirmationError = (message: string, needsRefresh: boolean) => {
    const current = confirmationRef.current;
    if (!current) {
      setError(message);
      return;
    }
    const next = { ...current, busy: false, error: message, needsRefresh };
    confirmationRef.current = next;
    setConfirmation(next);
  };

  const open = useCallback((target: RetirementTarget) => {
    if (pendingRef.current) return;
    const next: RetirementConfirmation = { target, busy: false, error: "", needsRefresh: false };
    confirmationRef.current = next;
    setConfirmation(next);
    setError("");
  }, []);

  const close = useCallback(() => {
    confirmationRef.current = null;
    setConfirmation(null);
  }, []);

  const refreshAfterProblem = useCallback(() => {
    if (pendingRef.current) return;
    confirmationRef.current = null;
    setConfirmation(null);
    setError("");
    settledRef.current();
  }, []);

  const confirm = useCallback(() => {
    const current = confirmationRef.current;
    if (!current || pendingRef.current) return;
    const target = current.target;
    if (!writeToken) {
      showConfirmationError(
        "The local service is not ready to save changes. Wait for it to reconnect and try again.",
        false,
      );
      return;
    }
    pendingRef.current = true;
    setPending(true);
    const busy = { ...current, busy: true, error: "", needsRefresh: false };
    confirmationRef.current = busy;
    setConfirmation(busy);
    let settled = false;
    const publishSettled = () => {
      if (settled) return;
      settled = true;
      settledRef.current();
    };
    void (async () => {
      try {
        const request = retirementRequestBody(target);
        const raw = await writeLifecycleJson(
          `/api/collection/named/collections/${encodeURIComponent(target.collectionId)}/delete`,
          request,
          writeToken,
        );
        const acknowledgement = parseRetirementAcknowledgement(raw, target);
        if ("error" in acknowledgement) {
          publishSettled();
          showConfirmationError(acknowledgement.error, true);
          return;
        }
        // The server confirmed the binder is gone; its browser-local leftover goes too.
        removeBinderPresentation(target.collectionId);
        publishSettled();
        // A dialog the user closed before the acknowledgement is a hidden
        // operation, not permission to replace a newer route or draft.
        const confirmationStillOpen = Boolean(confirmationRef.current);
        confirmationRef.current = null;
        setConfirmation(null);
        setError("");
        if (confirmationStillOpen && ownerKeyRef.current === ownerKeyOf(target)) retiredRef.current(target);
      } catch (caught) {
        publishSettled();
        showConfirmationError(retirementErrorMessage(caught), isRefreshRecommended(caught));
      } finally {
        publishSettled();
        pendingRef.current = false;
        setPending(false);
      }
    })();
  }, [writeToken]);

  const dismissError = useCallback(() => setError(""), []);

  return {
    confirmation,
    pending,
    error,
    open,
    close,
    confirm,
    refreshAfterProblem,
    dismissError,
  };
}
