import { type NamedCollectionLifecycle, namedCollectionLifecycleSchema } from "@mtg-tool/shared";
import { useEffect, useState } from "react";
import { parseWire, readApiJson } from "../api/client.js";

export type BinderLifecycle = "checking" | "unknown" | NamedCollectionLifecycle;
type BinderNoteState = Exclude<BinderLifecycle, NamedCollectionLifecycle>;

/** Current stores always allow Delete; these notes cover only an unverified state. */
export function binderMenuNote(lifecycle: BinderNoteState): string {
  if (lifecycle === "checking") return "Checking…";
  return "Could not check whether this binder can be deleted.";
}

/** Reads the server's live delete decision while a binder menu is open. */
export function useBinderLifecycle(collectionId: string, open: boolean): BinderLifecycle {
  const [state, setState] = useState<{ collectionId: string; lifecycle: BinderLifecycle }>({
    collectionId: "",
    lifecycle: "checking",
  });
  useEffect(() => {
    if (!open || !collectionId) return;
    const controller = new AbortController();
    setState({ collectionId, lifecycle: "checking" });
    readApiJson<unknown>(`/api/collection/named/collections/${encodeURIComponent(collectionId)}/lifecycle`, {
      signal: controller.signal,
    })
      .then((raw) => parseWire(namedCollectionLifecycleSchema, raw))
      .then((decision) => {
        if (!controller.signal.aborted)
          setState({
            collectionId,
            lifecycle: decision.collectionId === collectionId ? decision : "unknown",
          });
      })
      .catch(() => {
        if (!controller.signal.aborted) setState({ collectionId, lifecycle: "unknown" });
      });
    return () => controller.abort();
  }, [collectionId, open]);
  // A previous binder's answer must never enable this binder's Delete.
  return state.collectionId === collectionId ? state.lifecycle : "checking";
}

/** A delete is ready only when the server allows it and no write is in flight. */
export function binderDeleteReadiness(
  lifecycle: BinderLifecycle,
  writeToken: string,
  retirementPending: boolean,
): { ready: boolean; note: string } {
  const deletable = typeof lifecycle === "object";
  const blocked = !writeToken
    ? "Deleting needs the app's write permission. Reload the app and try again."
    : retirementPending
      ? "Another delete or restore is still in progress."
      : null;
  return { ready: deletable && blocked === null, note: deletable ? (blocked ?? "") : binderMenuNote(lifecycle) };
}
