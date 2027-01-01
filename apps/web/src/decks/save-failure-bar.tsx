import { compareDeckVersions, type DeckToken, type DeckVersionComparison } from "@mtg-tool/shared";
import { useEffect, useState } from "react";
import { deckFactsByEntry } from "./deck-facts.js";
import type { DeckWorkspace } from "./use-deck-workspace.js";
import {
  type ComparisonFactIndex,
  comparisonBoardLabels,
  requirementPrintingLabel,
} from "./version-comparison-model.js";

interface ReviewLine {
  key: string;
  text: string;
}

function repeatedNames(rows: readonly { name: string }[]) {
  const counts = new Map<string, number>();
  for (const row of rows) counts.set(row.name, (counts.get(row.name) ?? 0) + 1);
  return [...counts].filter(([, count]) => count > 1).map(([name]) => name);
}

function tokenLines(before: readonly DeckToken[], after: readonly DeckToken[]): ReviewLine[] {
  const beforeById = new Map(before.map((token) => [token.relatedScryfallId, token]));
  const afterById = new Map(after.map((token) => [token.relatedScryfallId, token]));
  const lines: ReviewLine[] = [];
  for (const token of after) {
    const previous = beforeById.get(token.relatedScryfallId);
    if (previous && JSON.stringify(previous) !== JSON.stringify(token))
      lines.push({ key: `token-changed:${token.relatedScryfallId}`, text: `Changed: ${token.name}` });
  }
  const removed = before.filter((token) => !afterById.has(token.relatedScryfallId));
  const added = after.filter((token) => !beforeById.has(token.relatedScryfallId));
  const matched = new Set<string>();
  for (const token of removed) {
    const replacement = added.find(
      (candidate) =>
        !matched.has(candidate.relatedScryfallId) &&
        (candidate.replaces === token.relatedScryfallId ||
          (token.replaces !== undefined && candidate.replaces === token.replaces)),
    );
    if (replacement) {
      matched.add(replacement.relatedScryfallId);
      lines.push({
        key: `token-changed:${replacement.relatedScryfallId}`,
        text: `Changed printing: ${replacement.name}`,
      });
    } else {
      lines.push({ key: `token-removed:${token.relatedScryfallId}`, text: `Removed: ${token.name}` });
    }
  }
  for (const token of added) {
    if (!matched.has(token.relatedScryfallId))
      lines.push({ key: `token-added:${token.relatedScryfallId}`, text: `Added: ${token.name}` });
  }
  return lines;
}

function reviewLines(
  comparison: DeckVersionComparison,
  before: DeckToken[],
  after: DeckToken[],
  beforeFacts: ComparisonFactIndex,
  afterFacts: ComparisonFactIndex,
) {
  const repeated = new Set(repeatedNames(comparison.entryChanges));
  const lines: ReviewLine[] = comparison.entryChanges.map((row) => {
    const delta = row.afterQuantity - row.beforeQuantity;
    const quantity = `${row.name} ${delta > 0 ? "+" : "−"}${Math.abs(delta)}`;
    return {
      key: row.key,
      text: repeated.has(row.name)
        ? `${quantity} · ${comparisonBoardLabels[row.board]} · ${requirementPrintingLabel(row, beforeFacts, afterFacts)}`
        : quantity,
    };
  });
  if (comparison.tokensChanged) {
    lines.push({ key: "token-printings", text: "Token printings changed" }, ...tokenLines(before, after));
  }
  return lines;
}

/** The kept draft against the revision it started from: what Discard would lose. */
function DraftReview({ workspace }: { workspace: DeckWorkspace }) {
  const buffer = workspace.buffers.current.get(workspace.deckId);
  if (!buffer) return null;
  const draft = buffer.document;
  const comparison = compareDeckVersions(buffer.baseDocument, draft);
  const facts = workspace.deckFactsIndex.current;
  const beforeFacts = deckFactsByEntry(workspace.deckId, buffer.baseDocument.version.entries, facts);
  const afterFacts = deckFactsByEntry(workspace.deckId, draft.version.entries, facts);
  const lines = reviewLines(
    comparison,
    buffer.baseDocument.version.tokens,
    draft.version.tokens,
    beforeFacts,
    afterFacts,
  );
  const head = buffer.failure?.kind === "conflict" ? buffer.failure.head.document.version.revision : undefined;
  return (
    <div className="deck-save-failure-review" role="region" aria-label="Your unsaved changes">
      <p>
        Your changes since revision {buffer.baseDocument.version.revision}
        {head === undefined ? "" : `; the latest saved revision is ${head}`}.
      </p>
      {lines.length ? (
        <ul>
          {lines.map((line) => (
            <li key={line.key}>{line.text}</li>
          ))}
        </ul>
      ) : (
        <p>No card changes.</p>
      )}
    </div>
  );
}

/** A failed save keeps the draft and says why; the choices depend on what the saved head shows (#1669). */
export function SaveFailureBar({ workspace }: { workspace: DeckWorkspace }) {
  const { buffers, deckId, discardUnsavedEdits, recheckSave, retrySave, saveFailure } = workspace;
  const [reviewing, setReviewing] = useState(false);
  useEffect(() => setReviewing(false), [deckId]);
  const failure = buffers.current.get(deckId)?.failure ?? { kind: "transient" as const };
  const discard = (
    <button type="button" onClick={discardUnsavedEdits}>
      Discard
    </button>
  );
  if (failure.kind === "conflict")
    return (
      <div className="deck-save-failure" role="alert">
        <span>
          This deck was saved elsewhere (revision {failure.head.document.version.revision}), so your edits cannot be
          saved over it. They are still here to review before you discard them.
        </span>
        <button
          type="button"
          className="secondary-button"
          aria-expanded={reviewing}
          onClick={() => {
            if (!reviewing) void recheckSave();
            setReviewing((open) => !open);
          }}
        >
          Review changes
        </button>
        {discard}
        {reviewing && <DraftReview workspace={workspace} />}
      </div>
    );
  if (failure.kind === "unknown")
    return (
      <div className="deck-save-failure" role="alert">
        <span>{saveFailure} Whether the save went through could not be checked. Your edits are still here.</span>
        <button type="button" className="secondary-button" onClick={() => void recheckSave()}>
          Check again
        </button>
        {discard}
      </div>
    );
  if (failure.kind === "catalog")
    return (
      <div className="deck-save-failure" role="alert">
        <span>
          The card data changed since you started editing. Your edits are still here and can be saved on the current
          data.
        </span>
        <button type="button" className="secondary-button" onClick={() => void retrySave(true)}>
          Retry on current catalog
        </button>
        {discard}
      </div>
    );
  const committedDetail = saveFailure.replace(/^Deck changes could not be saved[:.]?\s*/, "").trim();
  return (
    <div className="deck-save-failure" role="alert">
      <span>
        {failure.kind === "committed" ? (
          <>
            {committedDetail && `${committedDetail.replace(/[.]$/, "")}. `}Your earlier save went through. Changes made
            since are still here. Choose Retry to save them.
          </>
        ) : (
          <>{saveFailure} Your edits are still here.</>
        )}
      </span>
      <button type="button" className="secondary-button" onClick={() => void retrySave()}>
        Retry
      </button>
      {discard}
    </div>
  );
}
