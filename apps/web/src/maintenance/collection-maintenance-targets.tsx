import { useCallback, useEffect, useRef, useState } from "react";
import { namedCollectionOverviewSchema } from "@mtg-tool/shared";
import { parseWire, readApiJson } from "../api/client.js";

type MaintenanceTarget = {
  key: string;
  collectionId?: string;
  displayName: string;
  activeSnapshotId: string | null;
};

/** Load only on request. Errors and removed selections never select Main. */
export function useCollectionMaintenanceTargets(
  reloadSignal: number,
  legacyHead: string | null,
  renamedBinder: { collectionId: string; displayName: string } | null = null,
) {
  const [targets, setTargets] = useState<MaintenanceTarget[]>([]);
  const [selectedKey, setSelectedKey] = useState("");
  const [state, setState] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const [error, setError] = useState("");
  const requested = useRef(false);
  const pending = useRef<AbortController | null>(null);
  const legacyAvailable = useRef(false);
  const load = useCallback(async () => {
    requested.current = true;
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    setState("loading");
    setError("");
    try {
      const body = parseWire(
        namedCollectionOverviewSchema,
        await readApiJson<unknown>("/api/collection/named/collections", { signal: controller.signal }),
      );
      if (controller.signal.aborted || pending.current !== controller) return;
      legacyAvailable.current = body.state === "unavailable";
      setTargets(
        body.state === "unavailable"
          ? [{ key: "legacy-main", displayName: "Main collection", activeSnapshotId: null }]
          : body.collections.map(({ collectionId, displayName, activeSnapshotId }) => ({
              key: collectionId,
              collectionId,
              displayName,
              activeSnapshotId,
            })),
      );
      setState("ready");
    } catch (cause) {
      if (controller.signal.aborted || pending.current !== controller) return;
      setState("error");
      setError(cause instanceof Error ? cause.message : "Collections could not be loaded.");
    }
  }, []);
  useEffect(() => {
    if (requested.current) void load();
  }, [reloadSignal, load]);
  useEffect(() => () => pending.current?.abort(), []);
  // A rename only changes a label: patch it in place instead of re-reading the list.
  useEffect(() => {
    if (!renamedBinder) return;
    setTargets((current) =>
      current.map((item) =>
        item.collectionId === renamedBinder.collectionId ? { ...item, displayName: renamedBinder.displayName } : item,
      ),
    );
  }, [renamedBinder]);
  const selected = state === "ready" ? targets.find((target) => target.key === selectedKey) : undefined;
  const target = selected && legacyAvailable.current ? { ...selected, activeSnapshotId: legacyHead } : selected;
  const picker = (
    <div className="collection-export-controls">
      <select
        aria-label="Which binder?"
        value={selectedKey}
        disabled={state !== "ready"}
        onChange={(event) => setSelectedKey(event.target.value)}
      >
        <option value="">Choose a binder…</option>
        {targets.map((item) => (
          <option key={item.key} value={item.key}>
            {item.displayName}
          </option>
        ))}
      </select>
      <button
        type="button"
        className="safety-action safety-action--quiet"
        disabled={state === "loading"}
        aria-describedby={state === "loading" ? "binder-list-loading-reason" : undefined}
        onClick={() => void load()}
      >
        {state === "idle" ? "Load binders" : state === "loading" ? "Loading binders…" : "Refresh binders"}
      </button>
      {state === "loading" && (
        <small id="binder-list-loading-reason" className="why">
          Loading the list of binders…
        </small>
      )}
      {error && (
        <small className="safety-error" role="alert">
          {error}
        </small>
      )}
      {state === "ready" && selectedKey && !target && (
        <small className="safety-error" role="alert">
          This binder is no longer available. Choose another one.
        </small>
      )}
    </div>
  );
  return { target, picker };
}
