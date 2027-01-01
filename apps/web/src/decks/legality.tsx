import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  commanderDeckLegalityResponseSchema,
  type CommanderDeckLegalityResponse,
  type CommanderLegalityFinding,
  type CommanderLegalityReason,
  type CommanderLegalityResult,
  type DeckEntry,
  type DeckFormat,
  deckFormatLabels,
} from "@mtg-tool/shared";
import { parseWire, readApiJson } from "../api/client.js";
import { Icon } from "../shared/icons.js";
import { focusFirstIn, lockPageScroll } from "../shared/modal-focus.js";

type LegalityLoadState =
  | { state: "idle" }
  | { state: "loading" }
  | { state: "error"; message: string }
  | { state: "ready"; response: CommanderDeckLegalityResponse };

const reasonLabels: Record<string, string> = {
  "format-mismatch": "Commander format",
  "commander-count": "Commander count",
  "commander-quantity": "Commander quantity",
  "commander-eligibility": "Commander eligibility",
  "commander-pairing": "Commander pairing",
  "deck-size": "Deck size",
  "sideboard-size": "Sideboard size",
  "companion-count": "Companion count",
  "companion-quantity": "Companion quantity",
  "companion-identity": "Companion identity",
  "companion-profile-restriction": "Companion restriction",
  "companion-name-conflict": "Companion name restriction",
  "companion-color-identity": "Companion color identity",
  "companion-condition": "Companion condition",
  "card-facts": "Catalog card facts",
  "name-equivalence": "Official name equivalence",
  "copy-permission": "Copy permission",
  "pre-game-choice": "Pre-game choice",
  "catalog-snapshot-mismatch": "Catalog snapshot",
  "banned-list": "Banned list",
  "banned-card": "Banned card",
  "copy-limit": "Copy limit",
  "not-legal-in-format": "Not in this format",
  "card-legality": "Card legality",
  "color-identity": "Color identity",
  "basic-land-mana": "Basic-land mana",
};

const unavailableCopy: Record<Extract<CommanderDeckLegalityResponse, { state: "unavailable" }>["reason"], string> = {
  "deck-not-found": "This deck no longer exists.",
  "version-not-found": "This saved version is no longer available. Refresh the deck before trying again.",
  "no-active-profile": "",
  "profile-catalog-unavailable": "Required card data is unavailable.",
  "catalog-snapshot-mismatch": "The card data has changed.",
  "missing-card-facts": "Some cards are missing information needed for this check.",
};

/** The Modern sentence for a check that could not run; Commander keeps its own copy. */
export function modernUnavailableReason(reason: keyof typeof unavailableCopy): string {
  return unavailableCopy[reason] || "The Modern rules are not installed in this store yet.";
}

/** Cards beside the main deck; the companion is one of them. */
export function sideboardQuantity(entries: readonly DeckEntry[]): number {
  return entries
    .filter((entry) => entry.board === "sideboard" || entry.board === "companion")
    .reduce((sum, entry) => sum + entry.quantity, 0);
}

export function UnavailableLegalityMessage({ reason }: { reason: keyof typeof unavailableCopy }) {
  return <p>Legality check unavailable right now.{unavailableCopy[reason] && ` ${unavailableCopy[reason]}`}</p>;
}

/** Counts a deck against the checked profile's deck size; results stored before profiles carried one are Commander's. */
export function deckSizeLabel(
  quantity: number,
  deckSize: CommanderLegalityResult["deckSize"] = { state: "known", value: { exact: 100 } },
): { text: string; short: boolean } {
  if (deckSize.state !== "known") return { text: `${quantity} cards · deck size unknown`, short: false };
  const size = deckSize.value;
  if ("exact" in size) return { text: `${quantity}/${size.exact} cards`, short: quantity < size.exact };
  const range = size.max === null ? `at least ${size.min}` : `${size.min} to ${size.max}`;
  return { text: `${quantity} cards · ${range} needed`, short: quantity < size.min };
}

export function deckLegalityUrl(deckId: string, versionId: string): string {
  return `/api/decks/${encodeURIComponent(deckId)}/legality?versionId=${encodeURIComponent(versionId)}`;
}

export function legalityFindingLabel(reason: CommanderLegalityReason): string {
  const baseReason = reason.replace(/-(unknown|unsupported)$/u, "");
  return (
    reasonLabels[baseReason] ??
    baseReason
      .split("-")
      .map((word) => `${word[0]?.toLocaleUpperCase("en-US") ?? ""}${word.slice(1)}`)
      .join(" ")
  );
}

/** One group per reason label, in first-seen order. */
export function groupFindingsByReason(
  findings: CommanderLegalityFinding[],
): Array<{ label: string; findings: CommanderLegalityFinding[] }> {
  const groups = new Map<string, CommanderLegalityFinding[]>();
  for (const finding of findings) {
    const label = legalityFindingLabel(finding.reason);
    groups.set(label, [...(groups.get(label) ?? []), finding]);
  }
  return [...groups].map(([label, items]) => ({ label, findings: items }));
}

export function assertLegalityResponseTarget(
  response: CommanderDeckLegalityResponse,
  deckId: string,
  versionId: string,
): CommanderDeckLegalityResponse {
  if (response.deckId !== deckId) throw new Error("The legality service returned a result for another deck.");
  const responseVersionId =
    response.state !== "unavailable"
      ? response.deckVersionId
      : response.reason === "version-not-found"
        ? response.requestedVersionId
        : response.deckVersionId;
  if (responseVersionId !== undefined && responseVersionId !== versionId) {
    throw new Error("The legality service returned a result for another saved version. Try again.");
  }
  return response;
}

/** The deck cards behind an Oracle identity: entries sharing it, one per name. */
export function oracleIdCards(
  oracleId: string,
  entries: readonly DeckEntry[],
): Array<{ entryId: string; name: string }> {
  const cards = new Map<string, string>();
  for (const entry of entries) {
    if (entry.identity.state === "known" && entry.identity.oracleId === oracleId && !cards.has(entry.name)) {
      cards.set(entry.name, entry.entryId);
    }
  }
  return [...cards].map(([name, entryId]) => ({ name, entryId }));
}

/** The deck cards a finding is about. */
export function findingCards(
  finding: CommanderLegalityFinding,
  entries: readonly DeckEntry[],
): Array<{ entryId: string; name: string }> {
  return finding.oracleId ? oracleIdCards(finding.oracleId, entries) : [];
}

/** Scroll to a deck row and focus it. */
export function focusDeckEntryRow(entryId: string) {
  const row = document.querySelector<HTMLElement>(`[data-entry-id="${CSS.escape(entryId)}"]`);
  const disclosure = row?.closest("details");
  if (disclosure) disclosure.open = true;
  row?.scrollIntoView({ block: "center" });
  row?.focus();
}

function FindingGroups({
  findings,
  entries,
  plain = false,
  onFocusEntry,
}: {
  findings: CommanderLegalityFinding[];
  entries: readonly DeckEntry[];
  /** Show each finding's own sentence instead of only the card name. */
  plain?: boolean;
  onFocusEntry: (entryId: string) => void;
}) {
  return (
    <ul className="deck-legality-issues">
      {groupFindingsByReason(findings).map((group) => (
        <li key={group.label}>
          <strong>{group.label}</strong>
          {group.findings.map((finding, index) => {
            const cards = findingCards(finding, entries).slice(0, plain ? 1 : undefined);
            return cards.length > 0 ? (
              cards.map((card) => (
                <button
                  type="button"
                  className="deck-legality-card"
                  key={`${index}:${card.entryId}`}
                  onClick={() => onFocusEntry(card.entryId)}
                >
                  {(plain && finding.detail) || card.name}
                </button>
              ))
            ) : finding.detail ? (
              <span key={index}>{finding.detail}</span>
            ) : null;
          })}
        </li>
      ))}
    </ul>
  );
}

function Fold({ summary, children }: { summary: string; children: ReactNode }) {
  return (
    <details className="deck-legality-fold">
      <summary>{summary}</summary>
      {children}
    </details>
  );
}

/** Saved version and card-data IDs live here, out of the main view. */
function ReportDetails({ rows }: { rows: Array<[label: string, value: ReactNode, id?: string | undefined]> }) {
  return (
    <Fold summary="Details">
      <dl className="deck-legality-provenance" aria-label="Report details">
        {rows.map(([label, value, id]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>
              {value}
              {id && <code>{id}</code>}
            </dd>
          </div>
        ))}
      </dl>
    </Fold>
  );
}

export function DeckLegalityPanel({
  deckId,
  versionId,
  revision,
  savedPlayableQuantity,
  format = "commander-paper-multiplayer",
  reloadSignal = 0,
  summary,
  reportTarget,
  entries,
}: {
  entries: readonly DeckEntry[];
  deckId: string;
  versionId: string;
  revision: number;
  savedPlayableQuantity?: number;
  format?: DeckFormat;
  reloadSignal?: number;
  reportTarget: HTMLElement | null;
  summary: {
    label: ReactNode;
    state: string;
    detail: string;
    reasons: string[];
    catalogSnapshotId?: string;
    factsSnapshotId?: string;
  };
}) {
  const noFormat = format === "no-format";
  const modern = format === "modern-paper";
  const [loadState, setLoadState] = useState<LegalityLoadState>({ state: "idle" });
  const [open, setOpen] = useState(false);
  const requestNumber = useRef(0);
  const requestController = useRef<AbortController | null>(null);
  const dialogRef = useRef<HTMLElement | null>(null);
  const focusEntry = (entryId: string) => {
    setOpen(false);
    // Two frames: closing the dialog first hands focus back to its opener.
    window.requestAnimationFrame(() => window.requestAnimationFrame(() => focusDeckEntryRow(entryId)));
  };

  const load = useCallback(() => {
    requestController.current?.abort();
    const controller = new AbortController();
    const request = ++requestNumber.current;
    requestController.current = controller;
    setLoadState({ state: "loading" });
    void readApiJson(deckLegalityUrl(deckId, versionId), { signal: controller.signal })
      .then((value) => parseWire(commanderDeckLegalityResponseSchema, value))
      .then((response) => assertLegalityResponseTarget(response, deckId, versionId))
      .then((response) => {
        if (request === requestNumber.current) setLoadState({ state: "ready", response });
      })
      .catch((error) => {
        if ((error as Error).name !== "AbortError" && request === requestNumber.current) {
          setLoadState({ state: "error", message: (error as Error).message });
        }
      });
    return controller;
  }, [deckId, versionId]);

  useEffect(() => {
    requestController.current?.abort();
    requestNumber.current += 1;
    setLoadState({ state: "idle" });
    setOpen(false);
    return () => requestController.current?.abort();
  }, [deckId, versionId, reloadSignal]);

  const close = useCallback(() => {
    requestController.current?.abort();
    requestNumber.current += 1;
    setLoadState((current) => (current.state === "loading" ? { state: "idle" } : current));
    setOpen(false);
  }, []);

  useEffect(() => {
    if (!open) return;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const restore = lockPageScroll();
    const frame = window.requestAnimationFrame(() => focusFirstIn(dialogRef.current));
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        close();
      }
      if (event.key !== "Tab" || !dialogRef.current) return;
      const elements = [
        ...dialogRef.current.querySelectorAll<HTMLElement>(
          'button:not([disabled]), summary, input:not([disabled]), select:not([disabled]), [href], [tabindex]:not([tabindex="-1"])',
        ),
      ].filter((element) => !element.hasAttribute("hidden") && element.getClientRects().length > 0);
      if (!elements.length) {
        event.preventDefault();
        return;
      }
      const first = elements[0]!;
      const last = elements.at(-1)!;
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    const onBackdropClick = (event: MouseEvent) => {
      if (event.target === dialogRef.current?.parentElement) close();
    };
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("click", onBackdropClick);
    return () => {
      window.cancelAnimationFrame(frame);
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("click", onBackdropClick);
      restore();
      if (opener?.isConnected) opener.focus({ preventScroll: true });
    };
  }, [close, open]);

  useEffect(() => {
    if (!open || !dialogRef.current || dialogRef.current.contains(document.activeElement)) return;
    const frame = window.requestAnimationFrame(() => focusFirstIn(dialogRef.current));
    return () => window.cancelAnimationFrame(frame);
  }, [loadState.state, open]);

  const openReport = () => {
    setOpen(true);
    if (loadState.state === "idle") load();
  };

  const response = loadState.state === "ready" ? loadState.response : null;
  const evaluated = response?.state === "evaluated" ? response : null;
  const unavailable = response?.state === "unavailable" ? response : null;
  const unsupported = response?.state === "unsupported-format" ? response : null;
  const findings = evaluated?.result.findings ?? [];
  const failing = findings.filter((finding) => finding.state === "illegal");
  const unchecked = findings.filter((finding) => finding.state === "unknown" || finding.state === "unsupported");
  const passed = findings.filter((finding) => finding.state === "legal");
  const size =
    savedPlayableQuantity === undefined ? undefined : deckSizeLabel(savedPlayableQuantity, evaluated?.result.deckSize);
  const headline =
    loadState.state === "loading"
      ? { tone: "loading", text: "Checking this saved version…" }
      : evaluated
        ? size?.short
          ? { tone: "progress", text: "Deck in progress" }
          : failing.length > 0
            ? {
                tone: "illegal",
                text: `Not legal: ${failing.length} ${failing.length === 1 ? "thing" : "things"} to fix`,
              }
            : evaluated.result.state === "legal"
              ? { tone: "legal", text: "Ready to play" }
              : { tone: "unknown", text: "Can't check legality yet" }
        : loadState.state === "idle" || unavailable
          ? null
          : { tone: "unknown", text: "Can't check legality yet" };
  const detailRows: Array<[string, ReactNode, string?]> = [["Saved version", `Change ${revision}`, versionId]];
  if (evaluated?.catalogSnapshotId) detailRows.push(["Card-data snapshot", "", evaluated.catalogSnapshotId]);

  return (
    <>
      <span
        className={`deck-validation-state deck-validation-state--${summary.state}`}
        title={summary.detail}
        aria-live="polite"
      >
        {summary.label}
      </span>
      {reportTarget &&
        createPortal(
          <button type="button" className="deck-validation-report-action" aria-haspopup="dialog" onClick={openReport}>
            Validation report
          </button>,
          reportTarget,
        )}
      {open &&
        createPortal(
          <div className="deck-modal-backdrop deck-validation-backdrop">
            <section
              ref={dialogRef}
              className="deck-modal deck-validation-modal"
              role="dialog"
              aria-modal="true"
              aria-labelledby="deck-validation-title"
              data-version-id={versionId}
            >
              <div className="deck-modal-heading">
                <div>
                  <h2 id="deck-validation-title">Validation report</h2>
                </div>
                <button
                  type="button"
                  className="deck-modal-close"
                  data-dialog-initial-focus
                  aria-label="Close deck validation"
                  onClick={close}
                >
                  <Icon name="close" className="ui-icon--button" />
                </button>
              </div>
              {unsupported && (
                <div className="deck-legality-headline deck-legality-headline--unknown">
                  <strong>No format: Commander legality does not apply</strong>
                  {savedPlayableQuantity !== undefined && <p>{savedPlayableQuantity} cards</p>}
                </div>
              )}
              {headline && !noFormat && !unsupported && (
                <div className={`deck-legality-headline deck-legality-headline--${headline.tone}`} role="status">
                  <strong>{headline.text}</strong>
                  {loadState.state !== "loading" && size && (
                    <p>
                      {modern ? `${savedPlayableQuantity} cards · ${sideboardQuantity(entries)} sideboard` : size.text}
                      {evaluated &&
                        (modern
                          ? ` · Modern rules of ${evaluated.effectiveDate}${evaluated.result.cardDataDate ? ` · per Scryfall card data of ${evaluated.result.cardDataDate}` : ""}`
                          : evaluated.result.scryfallDataDate
                            ? ` · per Scryfall card data of ${evaluated.effectiveDate}`
                            : ` · Commander rules of ${evaluated.effectiveDate}`)}
                    </p>
                  )}
                </div>
              )}
              <div className="deck-legality-body">
                {noFormat && summary.reasons.length > 0 && (
                  <ul>
                    {summary.reasons.map((reason) => (
                      <li key={reason}>{reason}</li>
                    ))}
                  </ul>
                )}
                {loadState.state === "error" && (
                  <div className="deck-legality-callout deck-legality-callout--error" role="alert">
                    <div>
                      <strong>Legality check unavailable right now.</strong>
                      <p>{loadState.message}</p>
                    </div>
                    <button type="button" className="secondary-button" onClick={load}>
                      Try again
                    </button>
                  </div>
                )}
                {unavailable && (
                  <div className="deck-legality-callout deck-legality-callout--unavailable">
                    <div>
                      {modern ? (
                        <p>Legality check unavailable right now. {modernUnavailableReason(unavailable.reason)}</p>
                      ) : (
                        <UnavailableLegalityMessage reason={unavailable.reason} />
                      )}
                      {unavailable.unavailableOracleIds && (
                        <small>
                          {unavailable.unavailableOracleIds.length} card{" "}
                          {unavailable.unavailableOracleIds.length === 1 ? "identity is" : "identities are"} missing
                          required facts.
                        </small>
                      )}
                    </div>
                    <button type="button" className="secondary-button" onClick={load}>
                      Try again
                    </button>
                  </div>
                )}
                {failing.length > 0 && (
                  <FindingGroups findings={failing} entries={entries} plain={modern} onFocusEntry={focusEntry} />
                )}
                {unchecked.length > 0 && (
                  <Fold summary={`Couldn't check ${unchecked.length}`}>
                    <FindingGroups findings={unchecked} entries={entries} plain={modern} onFocusEntry={focusEntry} />
                  </Fold>
                )}
                {passed.length > 0 && (
                  <Fold summary={`${passed.length} ${passed.length === 1 ? "check" : "checks"} passed`}>
                    <ul className="deck-legality-passed">
                      {groupFindingsByReason(passed).map((group) => (
                        <li key={group.label}>
                          {group.findings[0]?.reason === "format-mismatch"
                            ? `${deckFormatLabels[format]} format`
                            : group.label}
                        </li>
                      ))}
                    </ul>
                  </Fold>
                )}
                {response && <ReportDetails rows={detailRows} />}
              </div>
            </section>
          </div>,
          document.body,
        )}
    </>
  );
}
