import {
  compareDeckVersions,
  type DeckDocument,
  type DeckEntryCatalogFactsResponse,
  type DeckVersionComparison,
  type DeckVersionSummary,
  deckDocumentResponseSchema,
  deckEntryCatalogFactsResponseSchema,
} from "@mtg-tool/shared";
import { useEffect, useMemo, useRef, useState } from "react";
import { parseWire, readApiJson } from "../api/client.js";
import { containFocus, lockPageScroll } from "../shared/modal-focus.js";
import {
  comparisonBoardLabels,
  indexComparisonFacts,
  requirementChangeLabel,
  requirementPrintingLabel,
} from "./version-comparison-model.js";
import "./text-export.css";
import "./version-comparison.css";

type Result = {
  key: string;
  before?: DeckDocument;
  after?: DeckDocument;
  comparison?: DeckVersionComparison;
  beforeFacts?: DeckEntryCatalogFactsResponse;
  afterFacts?: DeckEntryCatalogFactsResponse;
  factsUnavailable?: boolean;
  factsLoading?: boolean;
  error?: string;
};
export function DeckVersionComparisonDialog({
  deckId,
  versions,
  beforeId,
  afterId,
  onClose,
}: {
  deckId: string;
  versions: DeckVersionSummary[];
  beforeId: string;
  afterId: string;
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [choices] = useState(() => versions.map((version) => ({ ...version })));
  const [from, setFrom] = useState(beforeId),
    [to, setTo] = useState(afterId),
    [retry, setRetry] = useState(0);
  const [result, setResult] = useState<Result>();
  const [rowLimit, setRowLimit] = useState(60);
  const key = `${deckId}:${from}:${to}:${retry}`,
    keyRef = useRef(key);
  keyRef.current = key;
  const current = result?.key === key ? result : undefined;
  const beforeFacts = useMemo(() => indexComparisonFacts(current?.beforeFacts), [current?.beforeFacts]);
  const afterFacts = useMemo(() => indexComparisonFacts(current?.afterFacts), [current?.afterFacts]);
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const restore = lockPageScroll();
    dialog.showModal();
    return () => {
      dialog.close();
      restore();
      if (previous?.isConnected) previous.focus({ preventScroll: true });
    };
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    setRowLimit(60);
    const readDocument = async (id: string) => {
      const response = parseWire(
        deckDocumentResponseSchema,
        await readApiJson(`/api/decks/${encodeURIComponent(deckId)}/versions/${encodeURIComponent(id)}`, {
          signal: controller.signal,
        }),
      );
      if (response.document.deckId !== deckId || response.document.version.versionId !== id)
        throw new Error("The saved version response did not match your selection.");
      return response.document;
    };
    const readFacts = async (id: string) => {
      const facts = parseWire(
        deckEntryCatalogFactsResponseSchema,
        await readApiJson(`/api/decks/${encodeURIComponent(deckId)}/versions/${encodeURIComponent(id)}/facts`, {
          signal: controller.signal,
        }),
      );
      if (facts.versionId !== id) throw new Error("Printing details did not match the saved version.");
      return facts;
    };
    void (async () => {
      const before = await readDocument(from),
        after = from === to ? before : await readDocument(to);
      const comparison = compareDeckVersions(before, after);
      if (controller.signal.aborted || keyRef.current !== key) return;
      setResult({ key, before, after, comparison, factsLoading: true });
      const facts = await Promise.allSettled([readFacts(from), readFacts(to)]);
      if (controller.signal.aborted || keyRef.current !== key) return;
      setResult({
        key,
        before,
        after,
        comparison,
        beforeFacts: facts[0].status === "fulfilled" ? facts[0].value : undefined,
        afterFacts: facts[1].status === "fulfilled" ? facts[1].value : undefined,
        factsUnavailable: facts.some((value) => value.status === "rejected"),
      });
    })().catch((error: unknown) => {
      if (!controller.signal.aborted && keyRef.current === key)
        setResult({
          key,
          error:
            error instanceof SyntaxError
              ? "The local service returned an unexpected response. Try again."
              : error instanceof Error
                ? error.message
                : "Saved versions could not be loaded.",
        });
    });
    return () => controller.abort();
  }, [deckId, from, to, key]);
  const comparison = current?.comparison;
  const totals = comparison?.entryChanges.reduce(
    (sum, row) => ({
      added: sum.added + Math.max(0, row.afterQuantity - row.beforeQuantity),
      removed: sum.removed + Math.max(0, row.beforeQuantity - row.afterQuantity),
    }),
    { added: 0, removed: 0 },
  );
  return (
    <dialog
      ref={dialogRef}
      className="deck-text-export-dialog deck-version-comparison-dialog"
      aria-labelledby="deck-version-comparison-heading"
      onKeyDown={(event) => containFocus(event.currentTarget, event)}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
    >
      <h2 id="deck-version-comparison-heading">Compare saved versions</h2>
      <div className="deck-version-comparison-selectors">
        {[
          { label: "From change", value: from, setter: setFrom, id: "deck-comparison-from" },
          { label: "To change", value: to, setter: setTo, id: "deck-comparison-to" },
        ].map((choice) => (
          <div key={choice.id}>
            <label htmlFor={choice.id}>{choice.label}</label>
            <select id={choice.id} value={choice.value} onChange={(event) => choice.setter(event.target.value)}>
              {choices.map((version) => (
                <option key={version.versionId} value={version.versionId}>
                  Change {version.revision}
                  {version.active ? " · current when opened" : ""}
                </option>
              ))}
            </select>
          </div>
        ))}
      </div>
      {!current && <p role="status">Loading saved versions…</p>}
      {current?.error && (
        <div role="alert">
          <p>{current.error}</p>
          <button type="button" className="secondary-button" onClick={() => setRetry((value) => value + 1)}>
            Try again
          </button>
        </div>
      )}
      {comparison && current.before && current.after && (
        <div className="deck-version-comparison-results" aria-live="polite">
          <p className="deck-version-comparison-summary">
            Change {current.before.version.revision} → {current.after.version.revision} · Added requirements +
            {totals?.added} · Removed requirements −{totals?.removed}
          </p>
          <p className="deck-version-comparison-caption">A changed printing, finish or section shows on both sides.</p>
          {current.factsUnavailable && (
            <p>Some printing details are unavailable. Saved quantities and choices are still shown.</p>
          )}
          {comparison.entryChanges.length === 0 && <p>Saved card requirements are unchanged.</p>}
          <ul className="deck-version-comparison-rows">
            {comparison.entryChanges.slice(0, rowLimit).map((row) => (
              <li key={row.key}>
                <div>
                  <strong>{row.name}</strong>
                  <span>
                    {comparisonBoardLabels[row.board]} ·{" "}
                    {current.factsLoading && row.printing.state === "printing"
                      ? "Loading printing details…"
                      : requirementPrintingLabel(row, beforeFacts, afterFacts)}
                  </span>
                  {row.identity.state === "unknown" && (
                    <span>Unresolved identity · compared by its saved unresolved identifier</span>
                  )}
                  <details>
                    <summary>Saved identifiers</summary>
                    <p>
                      {row.identity.state === "known"
                        ? `Oracle: ${row.identity.oracleId}`
                        : `Unresolved: ${row.identity.unresolvedId}`}
                    </p>
                    {row.printing.state === "printing" && <p>Printing: {row.printing.printingId}</p>}
                  </details>
                </div>
                <div className="deck-version-comparison-quantity">
                  <span>{requirementChangeLabel(row)}</span>
                  <strong>
                    {row.beforeQuantity} → {row.afterQuantity}
                  </strong>
                </div>
              </li>
            ))}
          </ul>
          {comparison.entryChanges.length > rowLimit && (
            <button type="button" onClick={() => setRowLimit((value) => value + 60)}>
              Show more requirement changes ({rowLimit} of {comparison.entryChanges.length})
            </button>
          )}
          <section className="deck-version-comparison-metadata" aria-label="Saved details">
            <h3>Saved details</h3>
            <p>
              {comparison.titleChanged
                ? `Name: “${current.before.version.title}” → “${current.after.version.title}”`
                : "Deck name unchanged."}
            </p>
            <p>{comparison.preferencesChanged ? "Saved preferences changed." : "Saved preferences unchanged."}</p>
            <p>{comparison.tokensChanged ? "Tokens and extras changed." : "Tokens and extras unchanged."}</p>
            {comparison.notesChanged ? (
              <details>
                <summary>Notes changed</summary>
                <h4>From</h4>
                <pre>{current.before.version.notes || "No notes"}</pre>
                <h4>To</h4>
                <pre>{current.after.version.notes || "No notes"}</pre>
              </details>
            ) : (
              <p>Notes unchanged.</p>
            )}
          </section>
        </div>
      )}
      <div className="deck-text-export-actions">
        <button type="button" onClick={onClose}>
          Close comparison
        </button>
      </div>
    </dialog>
  );
}
