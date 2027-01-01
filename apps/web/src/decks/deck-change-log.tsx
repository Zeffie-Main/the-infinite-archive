import {
  compareDeckVersions,
  type DeckDocument,
  type DeckVersionComparison,
  type DeckVersionSummary,
  deckDocumentResponseSchema,
} from "@mtg-tool/shared";
import { useEffect, useMemo, useRef, useState } from "react";
import { parseWire, readApiJson } from "../api/client.js";
import { DeckVersionComparisonDialog } from "./version-comparison.js";

const PAGE = 20;
const LINES = 8;

/** Adjacent saved revisions, newest first: each row compares a revision with the one before it. */
export function changePairs(versions: DeckVersionSummary[]) {
  const sorted = [...versions].sort((a, b) => b.revision - a.revision);
  return sorted.slice(0, -1).map((after, index) => ({ before: sorted[index + 1]!, after }));
}

export function changeLines(comparison: DeckVersionComparison) {
  return comparison.entryChanges.map((row) => {
    const delta = row.afterQuantity - row.beforeQuantity;
    return `${row.name} ${delta > 0 ? "+" : "−"}${Math.abs(delta)}`;
  });
}

type Cache = Map<string, DeckDocument>;

function ChangeRow({
  deckId,
  pair,
  open,
  cache,
  onCompare,
}: {
  deckId: string;
  pair: { before: DeckVersionSummary; after: DeckVersionSummary };
  open: boolean;
  cache: Cache;
  onCompare: () => void;
}) {
  const [state, setState] = useState<DeckVersionComparison | "error">();
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    const read = async (id: string) => {
      const hit = cache.get(id);
      if (hit) return hit;
      const { document } = parseWire(
        deckDocumentResponseSchema,
        await readApiJson(`/api/decks/${encodeURIComponent(deckId)}/versions/${encodeURIComponent(id)}`, {
          signal: controller.signal,
        }),
      );
      if (document.deckId !== deckId || document.version.versionId !== id)
        throw new Error("The saved version response did not match your selection.");
      cache.set(id, document);
      return document;
    };
    setState(undefined);
    void Promise.all([read(pair.before.versionId), read(pair.after.versionId)])
      .then(([before, after]) => {
        if (!controller.signal.aborted) setState(compareDeckVersions(before, after));
      })
      .catch(() => {
        if (!controller.signal.aborted) setState("error");
      });
    return () => controller.abort();
  }, [open, deckId, pair.before.versionId, pair.after.versionId, cache, retry]);
  const lines = state && state !== "error" ? changeLines(state) : [];
  const added = state && state !== "error" ? sum(state, 1) : 0;
  const removed = state && state !== "error" ? sum(state, -1) : 0;
  return (
    <li style={{ display: "flex", flexWrap: "wrap", gap: "0.4rem 0.75rem", alignItems: "baseline" }}>
      <strong>Change {pair.after.revision}</strong>
      <span>{new Date(pair.after.createdAt).toLocaleString()}</span>
      {state === undefined && <span role="status">Loading…</span>}
      {state === "error" && (
        <>
          <span role="alert">Unavailable</span>
          <button type="button" onClick={() => setRetry((value) => value + 1)}>
            Retry
          </button>
        </>
      )}
      {state && state !== "error" && (
        <>
          {lines.length === 0 ? (
            <span>No card changes</span>
          ) : (
            <>
              <span>
                +{added} −{removed}
              </span>
              <span style={{ flexBasis: "100%", overflowWrap: "anywhere" }}>
                {lines.slice(0, LINES).join(", ")}
                {lines.length > LINES ? ` and ${lines.length - LINES} more` : ""}
              </span>
            </>
          )}
          <button type="button" aria-label={`Compare change ${pair.after.revision}`} onClick={onCompare}>
            Compare
          </button>
        </>
      )}
    </li>
  );
}

function sum(comparison: DeckVersionComparison, sign: 1 | -1) {
  return comparison.entryChanges.reduce(
    (total, row) => total + Math.max(0, sign * (row.afterQuantity - row.beforeQuantity)),
    0,
  );
}

export function DeckChangeLog({
  deckId,
  versions,
  open,
}: {
  deckId: string;
  versions: DeckVersionSummary[];
  open: boolean;
}) {
  const cache = useRef<Cache>(new Map()).current;
  const [limit, setLimit] = useState(PAGE);
  const [comparing, setComparing] = useState<{ before: string; after: string }>();
  const pairs = useMemo(() => changePairs(versions), [versions]);
  return (
    <section aria-label="Recent changes">
      <h4>Recent changes</h4>
      {pairs.length === 0 ? (
        <p>No earlier saved revision to compare.</p>
      ) : (
        <ul style={{ listStyle: "none", padding: 0, display: "grid", gap: "0.5rem" }}>
          {pairs.slice(0, limit).map((pair) => (
            <ChangeRow
              key={pair.after.versionId}
              deckId={deckId}
              pair={pair}
              open={open}
              cache={cache}
              onCompare={() => setComparing({ before: pair.before.versionId, after: pair.after.versionId })}
            />
          ))}
        </ul>
      )}
      {pairs.length > limit && (
        <button type="button" onClick={() => setLimit((value) => value + PAGE)}>
          Show older
        </button>
      )}
      {comparing && (
        <DeckVersionComparisonDialog
          deckId={deckId}
          versions={versions}
          beforeId={comparing.before}
          afterId={comparing.after}
          onClose={() => setComparing(undefined)}
        />
      )}
    </section>
  );
}
