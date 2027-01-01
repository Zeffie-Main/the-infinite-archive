import { useEffect, useState } from "react";
import { readApiJson } from "../api/client.js";
import { SheetActions, SheetDialog } from "../shared/sheet.js";
import type { CollectionItem, CollectionReview } from "../shared/types.js";
import { CollectionCard } from "./collection-presentation.js";
import "./collection-copies-dialog.css";

type CollectionDetailPage = Omit<CollectionReview, "sourceNamespace" | "sourceKind"> & {
  displayName?: string;
  collectionId?: string;
  kind?: "import" | "manual";
};

type CopiesState =
  | { kind: "loading" }
  | { kind: "ready"; items: CollectionItem[] }
  | { kind: "error"; message: string };

const COPIES_PAGE_SIZE = 60;

/** The grouped tile's copies picker, used before viewing or changing one exact lot. */
export function CollectionCopiesDialog({
  title,
  subtitle,
  basePath,
  named,
  collectionId,
  query,
  oracleId,
  writeToken,
  refreshKey = "",
  onClose,
  onChoose,
}: {
  title: string;
  subtitle?: string;
  basePath: string;
  named: boolean;
  collectionId?: string;
  /** The list's search, filters and set, without paging, card or grouping. */
  query: string;
  oracleId: string;
  writeToken: string;
  /** Reloads the rows after an edit replaces a lot on the list behind the box. */
  refreshKey?: string;
  onClose: () => void;
  onChoose: (copy: CollectionItem, trigger: HTMLElement | null, copies: CollectionItem[]) => void;
}) {
  const [state, setState] = useState<CopiesState>({ kind: "loading" });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setState((current) => (current.kind === "ready" ? current : { kind: "loading" }));
    const load = async () => {
      const items: CollectionItem[] = [];
      const seen = new Set<string>();
      let snapshot: string | null | undefined;
      let offset = 0;
      for (;;) {
        const params = new URLSearchParams(query);
        params.set("card", oracleId);
        params.set("offset", String(offset));
        params.set("limit", String(COPIES_PAGE_SIZE));
        const body = await readApiJson<CollectionDetailPage | { error?: string }>(`${basePath}?${params}`, {
          signal: controller.signal,
        });
        if (!("items" in body)) {
          throw new Error("error" in body && body.error ? body.error : "The copies are unavailable.");
        }
        if (named) {
          if (body.collectionId !== collectionId) {
            throw new Error("The local service returned a collection that does not match the requested one.");
          }
        } else if (body.collectionId !== undefined) {
          throw new Error("The local service returned a scoped collection for the legacy collection.");
        }
        if (snapshot === undefined) snapshot = body.activeSnapshotId;
        else if (body.activeSnapshotId !== snapshot) {
          throw new Error("This binder changed while its copies were loading. Try again.");
        }
        const previous = items.length;
        for (const item of body.items) {
          if (seen.has(item.lotId)) continue;
          seen.add(item.lotId);
          items.push(item);
        }
        if (items.length >= body.matchingLots || body.items.length === 0 || items.length === previous) break;
        offset = items.length;
      }
      if (!controller.signal.aborted) setState({ kind: "ready", items });
    };
    load().catch((error: unknown) => {
      if (controller.signal.aborted || (error as Error).name === "AbortError") return;
      setState({
        kind: "error",
        message: (error as Error).message || "The copies could not be loaded.",
      });
    });
    return () => controller.abort();
  }, [attempt, basePath, collectionId, named, oracleId, query, refreshKey]);

  const copies = state.kind === "ready" ? state.items : [];

  return (
    <SheetDialog title={title} subtitle={subtitle} className="sheet--wide collection-copies-dialog" onClose={onClose}>
      {state.kind === "loading" && (
        <p className="sheet-body" role="status">
          Loading copies…
        </p>
      )}
      {state.kind === "error" && (
        <div className="sheet-error" role="alert">
          <p>{state.message}</p>
          <button type="button" className="secondary-button" onClick={() => setAttempt((value) => value + 1)}>
            Try again
          </button>
        </div>
      )}
      {state.kind === "ready" &&
        (copies.length > 0 ? (
          <div className="collection-list collection-list--list browse-grid browse-grid--list collection-copies-list">
            {copies.map((copy) => (
              <CollectionCard
                key={copy.lotId}
                item={copy}
                view="list"
                writeToken={writeToken}
                onPreview={(trigger) => {
                  trigger?.focus();
                  onChoose(copy, trigger ?? null, copies);
                }}
              />
            ))}
          </div>
        ) : (
          <p className="sheet-body">No copies found.</p>
        ))}
      <SheetActions>
        <button type="button" className="sheet-text-button" onClick={onClose}>
          Close
        </button>
      </SheetActions>
    </SheetDialog>
  );
}
