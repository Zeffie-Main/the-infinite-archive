import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  commanderDeckLegalityResponseSchema,
  commanderDeckValidationResponseSchema,
  type CommanderDeckLegalityResponse,
  type CommanderDeckValidationIssue,
  type CommanderDeckValidationResponse,
  type CommanderDeckValidationResult,
  type CommanderDeckValidationState,
  type CommanderPartnerHint,
  type DeckEntry,
  type DeckEntryCatalogFactsResponse,
  type DeckFormat,
  deckFormatLabels,
} from "@mtg-tool/shared";
import { parseWire, readApiJson, writeApiJson } from "../api/client.js";
import { formatMoney } from "../shared/formatting.js";
import { Icon } from "../shared/icons.js";
import {
  bracketBreakdown,
  bracketLabel,
  bracketNumber,
  bracketWinTurn,
  useBracketResult,
} from "./build/build-bracket.js";
import { SaveAndValidateDialog } from "./build/build-save.js";
import { needsValidation } from "./needs-validation.js";
import type { DeckSaveState } from "./edit-buffer.js";
import {
  assertLegalityResponseTarget,
  DeckLegalityPanel,
  deckLegalityUrl,
  focusDeckEntryRow,
  modernUnavailableReason,
  oracleIdCards,
  sideboardQuantity,
} from "./legality.js";
import {
  BracketPopover,
  DeckPopover,
  openCardDataSettings,
  ValidationStatusTip,
  validationFixDestination,
} from "./validation-help.js";

type ValidationLoadState =
  | { state: "loading" }
  | { state: "error" }
  | { state: "ready"; response: CommanderDeckValidationResponse };

const stateCopy: Record<CommanderDeckValidationState, { label: string; detail: string }> = {
  "in-progress": { label: "In progress", detail: "Keep building; validation becomes final at 100 playable cards." },
  valid: { label: "Legal", detail: "Count, Commander, card quantities, and color identity pass." },
  invalid: { label: "Not legal", detail: "The deck has a structural issue to resolve." },
  unknown: { label: "Unknown", detail: "Missing card facts prevent a legal result." },
};

// D127: the user-facing list holds firm construction failures; unresolved facts stay in the report and popover.
const definitiveIssues = new Set<CommanderDeckValidationIssue>([
  "count-under",
  "count-over",
  "commander-missing",
  "commander-shape",
  "duplicate-name",
  "off-color",
]);

const issueCopy: Partial<Record<CommanderDeckValidationIssue, string>> = {
  "count-under": "The deck has fewer than 100 playable cards.",
  "count-over": "The deck has more than 100 playable cards.",
  "commander-missing": "Set a Commander before this deck can be legal.",
  "commander-shape":
    "These Commanders are not allowed together. Use one single-copy Commander, or two that form a legal pair (Partner, Background or Doctor).",
  "duplicate-name": "One or more card names exceed their allowed quantity.",
  "off-color": "One or more cards are outside the Commander's color identity.",
  "identity-unknown": "One or more card identities are unresolved.",
  "card-facts-missing": "Source-backed facts are missing for one or more cards.",
  "copy-facts-unknown": "Card type or copy-permission facts are incomplete.",
  "commander-color-unknown": "The Commander's sourced color identity is unavailable.",
  "card-color-unknown": "A playable card's sourced color identity is unavailable.",
};

export function deckValidationUrl(deckId: string, versionId: string): string {
  return `/api/decks/${encodeURIComponent(deckId)}/validation?versionId=${encodeURIComponent(versionId)}`;
}

export function assertValidationResponseTarget(
  response: CommanderDeckValidationResponse,
  deckId: string,
  versionId: string,
): CommanderDeckValidationResponse {
  if (response.deckId !== deckId) throw new Error("The validation service returned another deck.");
  const responseVersionId = response.state === "evaluated" ? response.deckVersionId : response.requestedVersionId;
  if (responseVersionId !== undefined && responseVersionId !== versionId) {
    throw new Error("The validation service returned another saved version.");
  }
  return response;
}

export function validationDetail(state: CommanderDeckValidationState, issues: CommanderDeckValidationIssue[]): string {
  if (state === "in-progress" || state === "valid") return stateCopy[state].detail;
  return (
    issues.map((issue) => issueCopy[issue]).find((copy): copy is string => copy !== undefined) ??
    stateCopy[state].detail
  );
}

export function validationReasons(
  state: CommanderDeckValidationState,
  issues: CommanderDeckValidationIssue[],
): string[] {
  if (state === "in-progress" || state === "valid") return [stateCopy[state].detail];
  const reasons = [...new Set(issues.flatMap((issue) => (issueCopy[issue] ? [issueCopy[issue]!] : [])))];
  return reasons.length ? reasons : [stateCopy[state].detail];
}

/** The named deck cards behind an issue, resolved from its Oracle identities. */
export function validationIssueCards(
  issue: CommanderDeckValidationIssue | undefined,
  issueOracleIds: CommanderDeckValidationResult["issueOracleIds"],
  entries: readonly DeckEntry[],
): Array<{ entryId: string; name: string }> {
  if (!issue) return [];
  const cards = new Map<string, string>();
  for (const oracleId of issueOracleIds?.[issue] ?? []) {
    for (const card of oracleIdCards(oracleId, entries)) cards.set(card.entryId, card.name);
  }
  return [...cards].map(([entryId, name]) => ({ entryId, name }));
}

function joinNames(names: string[]): string {
  return names.length < 3 ? names.join(" and ") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

/** One plain sentence per issue; named cards come from the issue's Oracle identities, never a guess. */
function validationIssueSentence(
  issue: CommanderDeckValidationIssue,
  issueOracleIds: CommanderDeckValidationResult["issueOracleIds"],
  entries: readonly DeckEntry[],
): string {
  const names = [...new Set(validationIssueCards(issue, issueOracleIds, entries).map((card) => card.name))];
  const listed = joinNames(names);
  switch (issue) {
    case "count-under":
      return "The deck has fewer than 100 cards.";
    case "count-over":
      return "The deck has more than 100 cards.";
    case "commander-missing":
      return "The deck has no Commander.";
    case "commander-shape": {
      const commanders = [
        ...new Set(entries.filter((entry) => entry.board === "commander").map((entry) => entry.name)),
      ];
      if (commanders.length > 1) return `${joinNames(commanders)} cannot lead the deck together.`;
      return commanders.length === 1
        ? `${commanders[0]} must be one single card to be the Commander.`
        : "The Commanders are not a legal pair.";
    }
    case "duplicate-name":
      if (names.length > 1) return `${listed} have more copies than this deck allows.`;
      return names.length === 1
        ? `${names[0]} has more copies than this deck allows.`
        : "A card has more copies than this deck allows.";
    case "off-color":
      if (names.length > 1) return `${listed} are outside the Commander's color identity.`;
      return names.length === 1
        ? `${names[0]} is outside the Commander's color identity.`
        : "A card is outside the Commander's color identity.";
    case "identity-unknown":
      return "Some cards have an unresolved card identity.";
    case "card-facts-missing":
      return names.length ? `Card facts are missing for ${listed}.` : "Card facts are missing for some cards.";
    case "copy-facts-unknown":
      return "Copy limits are unknown for some cards.";
    case "commander-color-unknown":
      return "The Commander's color identity is unavailable.";
    case "card-color-unknown":
      return "Some cards have an unavailable color identity.";
  }
}

export function deckPricePresentation(summary: DeckEntryCatalogFactsResponse["priceSummary"] | undefined): {
  label: string;
  detail: string;
  state: "checking" | DeckEntryCatalogFactsResponse["priceSummary"]["state"];
  prefix?: string;
  unpricedQuantity?: number;
} {
  if (!summary)
    return {
      label: "…",
      detail: "Checking current prices for this saved version.",
      state: "checking",
    };
  if (summary.state === "unavailable")
    return {
      label: "—",
      detail: `No current prices are available for the ${summary.totalQuantity} playable cards in this deck.`,
      state: summary.state,
    };
  const formatted = formatMoney(summary.amount, summary.currency);
  if (summary.state === "partial") {
    const unpricedQuantity = summary.totalQuantity - summary.pricedQuantity;
    const prefix = `${formatted} +${unpricedQuantity}`;
    return {
      label: `${prefix} unpriced`,
      detail: `${formatted} covers ${summary.pricedQuantity} of ${summary.totalQuantity} playable cards; cards without a current price are not counted.`,
      state: summary.state,
      prefix,
      unpricedQuantity,
    };
  }
  return {
    label: formatted,
    detail: `Current prices for all ${summary.totalQuantity} playable cards in this deck.`,
    state: summary.state,
  };
}

function partnerHintKeyword(hint: CommanderPartnerHint): string {
  switch (hint.kind) {
    case "partner":
      return "Partner";
    case "partner-keyed":
      return `Partner—${hint.label ?? hint.key}`;
    case "partner-with":
      return `Partner with ${hint.partnerName}`;
    case "friends-forever":
      return "Friends forever";
    case "choose-a-background":
      return "Choose a Background";
    case "doctors-companion":
      return "Doctor's companion";
  }
}

export function partnerHintText(hint: CommanderPartnerHint): string {
  const keyword = partnerHintKeyword(hint);
  switch (hint.kind) {
    case "partner-keyed":
      return `${keyword}. You may add a second commander with the same partner keyword.`;
    case "partner-with":
      return `${keyword}. You may add that commander as a second commander.`;
    case "choose-a-background":
      return `${keyword}. You may add a Background as a second commander.`;
    case "doctors-companion":
      return `${keyword}. You may add The Doctor as a second commander.`;
    default:
      return `${keyword}. You may add a second commander.`;
  }
}

/** The saved hint stops describing the draft once a write is pending or a second Commander is shown. */
export function displayedPartnerHint(
  savedHint: CommanderPartnerHint | undefined,
  entries: readonly DeckEntry[],
  saveState: DeckSaveState,
): CommanderPartnerHint | undefined {
  if (saveState !== "idle") return undefined;
  return entries.filter((entry) => entry.board === "commander").length >= 2 ? undefined : savedHint;
}

/** Advisory, collapsed by default; it never changes the validity text. */
export function CommanderPartnerHintToggle({ hint }: { hint: CommanderPartnerHint }) {
  const [open, setOpen] = useState(false);
  const textId = useId();
  return (
    <span className="deck-partner-hint">
      <button
        type="button"
        className="deck-partner-hint-toggle"
        aria-label={`Commander partner hint: ${partnerHintKeyword(hint)}`}
        aria-expanded={open}
        aria-controls={textId}
        onClick={() => setOpen((value) => !value)}
      >
        <Icon name="warning" className="ui-icon--button" />
      </button>
      <span id={textId} className="deck-partner-hint-text" hidden={!open}>
        {partnerHintText(hint)}
      </span>
    </span>
  );
}

type PresentedValidation = {
  deckId: string;
  versionId: string;
  signature: string;
  response?: CommanderDeckValidationResponse;
  failed?: boolean;
};

type HeaderStatus = {
  label: string;
  state: CommanderDeckValidationState | "checking";
  detail: string;
  reasons: string[];
  showDetail: boolean;
};

/** The Modern header reads the legality report itself: a missing or failed check is Unknown, never a pass. */
function modernHeaderStatus(
  response: CommanderDeckLegalityResponse | "failed" | undefined,
  playableQuantity: number,
): HeaderStatus {
  if (!response)
    return {
      label: "Checking",
      state: "checking",
      detail: "Checking this saved version…",
      reasons: [],
      showDetail: false,
    };
  const unknown = (reasons: string[]): HeaderStatus => ({
    label: "Unknown",
    state: "unknown",
    detail: reasons[0] ?? "Some cards could not be checked.",
    reasons: reasons.length ? reasons : ["Some cards could not be checked."],
    showDetail: true,
  });
  if (response === "failed") return unknown(["Validation could not be checked."]);
  if (response.state !== "evaluated")
    return unknown([
      response.state === "unavailable" ? modernUnavailableReason(response.reason) : "Card data could not be checked.",
    ]);
  const { deckSize, findings, state } = response.result;
  const details = (states: readonly string[]) =>
    findings.flatMap((finding) => (states.includes(finding.state) && finding.detail ? [finding.detail] : []));
  if (state === "legal")
    return { label: "Legal", state: "valid", detail: "Every Modern check passed.", reasons: [], showDetail: false };
  const failing = details(["illegal"]);
  if (failing.length === 0) return unknown(details(["unknown", "unsupported"]));
  const minimum = deckSize?.state === "known" && "min" in deckSize.value ? deckSize.value.min : 0;
  if (playableQuantity < minimum)
    return {
      label: "Not legal yet",
      state: "in-progress",
      detail: failing.join(" "),
      reasons: failing,
      showDetail: false,
    };
  return {
    label: `Not legal · ${failing.length} ${failing.length === 1 ? "issue" : "issues"}`,
    state: "invalid",
    detail: failing.join(" "),
    reasons: failing,
    showDetail: true,
  };
}

export function DeckValidationSummary({
  barTarget,
  deckId,
  versionId,
  storedBracket,
  storedValidation,
  revision,
  format = "commander-paper-multiplayer",
  playableQuantity,
  savedPlayableQuantity,
  priceSummary,
  reportTarget,
  entries,
  savedNotice = false,
  saveState = "idle",
  loading = false,
  opening = false,
  reloadSignal = 0,
  draftUnsaved = false,
  flushPending,
  onViewBracketAnalysis,
  writeToken = "",
}: {
  barTarget?: HTMLElement | null;
  entries: readonly DeckEntry[];
  reloadSignal?: number;
  deckId: string;
  versionId: string;
  storedBracket?: NonNullable<import("@mtg-tool/shared").DeckDocument["checks"]>["bracket"];
  storedValidation?: NonNullable<import("@mtg-tool/shared").DeckDocument["checks"]>["validation"];
  revision: number;
  format?: DeckFormat;
  playableQuantity: number;
  /** The displayed saved version's playable count for its report; undefined omits the count. */
  savedPlayableQuantity?: number;
  priceSummary?: DeckEntryCatalogFactsResponse["priceSummary"];
  reportTarget: HTMLElement | null;
  /** Transient confirmation after a saved edit, shown beside the validity state. */
  savedNotice?: boolean;
  /** The in-flight save state stays beside the validity state, never above the deck. */
  saveState?: DeckSaveState;
  /** The retained revision is visible while the current one loads; edits wait for it. */
  loading?: boolean;
  /** Keep automatic reads behind the active revision check on a retained open. */
  opening?: boolean;
  /** A Build draft or failed save holds edits no saved version has; Validate asks before saving them (#1673). */
  draftUnsaved?: boolean;
  /** Resolves the acknowledged saved version to validate. `saveDraft` is the user's consent to write the draft first.
   * undefined: nothing to check, because the save failed (its own alert says so) or the draft moved on meanwhile. */
  flushPending?: (saveDraft: boolean) => Promise<string | undefined>;
  /** Opens the full bracket breakdown (Build mode); the popover link is left out without it. */
  onViewBracketAnalysis?: () => void;
  /** Enables the guarded background Spellbook refresh for the bracket. */
  writeToken?: string;
}) {
  const parsedStored = commanderDeckValidationResponseSchema.safeParse(storedValidation);
  const stored =
    parsedStored.success &&
    parsedStored.data.state === "evaluated" &&
    parsedStored.data.deckId === deckId &&
    parsedStored.data.deckVersionId === versionId &&
    parsedStored.data.result.format === format
      ? parsedStored.data
      : undefined;
  const [loadState, setLoadState] = useState<ValidationLoadState>({ state: "loading" });
  const [presented, setPresented] = useState<PresentedValidation | null>(null);
  const [checking, setChecking] = useState(false);
  const [askSave, setAskSave] = useState(false);
  const summary = useRef<HTMLElement>(null);
  const [issuesOpen, setIssuesOpen] = useState(false);
  const [unpricedOpen, setUnpricedOpen] = useState(false);
  const issuesId = useId();
  const unpricedId = useId();
  const requestNumber = useRef(0);
  const manualRequest = useRef<AbortController | null>(null);
  const signatureRef = useRef("");
  const modern = format === "modern-paper";
  const [legality, setLegality] = useState<{ versionId: string; response: CommanderDeckLegalityResponse | "failed" }>();
  const estimate = useBracketResult(deckId, versionId, writeToken, !opening && !modern, storedBracket);
  const signature = JSON.stringify(entries);
  signatureRef.current = signature;
  const storedSignature = useRef({ deckId, versionId, signature });
  if (storedSignature.current.deckId !== deckId || storedSignature.current.versionId !== versionId) {
    storedSignature.current = { deckId, versionId, signature };
  }

  useEffect(() => {
    setIssuesOpen(false);
    setUnpricedOpen(false);
  }, [deckId, versionId]);

  useEffect(() => {
    if (opening || !stored?.identityStale || !writeToken) return;
    const controller = new AbortController();
    const request = ++requestNumber.current;
    const signatureAtRequest = signatureRef.current;
    void writeApiJson(deckValidationUrl(deckId, versionId), {
      method: "POST",
      body: { versionId },
      writeToken,
      signal: controller.signal,
    })
      .then((value) => parseWire(commanderDeckValidationResponseSchema, value))
      .then((response) => assertValidationResponseTarget(response, deckId, versionId))
      .then((response) => {
        if (controller.signal.aborted || request !== requestNumber.current) return;
        setLoadState({ state: "ready", response });
        setPresented({ deckId, versionId, signature: signatureAtRequest, response });
      })
      .catch(() => {});
    return () => controller.abort();
  }, [deckId, versionId, opening, stored?.identityStale, writeToken]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: reloadSignal rechecks the same version after a card update.
  useEffect(() => {
    if (!modern || opening) return;
    const controller = new AbortController();
    setLegality(undefined);
    void readApiJson(deckLegalityUrl(deckId, versionId), { signal: controller.signal })
      .then((value) => parseWire(commanderDeckLegalityResponseSchema, value))
      .then((response) => assertLegalityResponseTarget(response, deckId, versionId))
      .then((response) => {
        if (!controller.signal.aborted) setLegality({ versionId, response });
      })
      .catch(() => {
        if (!controller.signal.aborted) setLegality({ versionId, response: "failed" });
      });
    return () => controller.abort();
  }, [modern, opening, deckId, versionId, reloadSignal]);

  useEffect(() => () => manualRequest.current?.abort(), []);
  useEffect(() => {
    if (!draftUnsaved || checking) setAskSave(false);
  }, [draftUnsaved, checking]);

  const validate = async (saveDraft = false) => {
    if (checking) return;
    requestNumber.current += 1;
    setChecking(true);
    const requested = new AbortController();
    manualRequest.current?.abort();
    manualRequest.current = requested;
    let target = { deckId, versionId, signature };
    try {
      const savedVersionId = flushPending ? await flushPending(saveDraft) : versionId;
      if (!savedVersionId) return;
      target = { deckId, versionId: savedVersionId, signature: signatureRef.current };
      const response = await writeApiJson(deckValidationUrl(deckId, savedVersionId), {
        method: "POST",
        body: { versionId: savedVersionId },
        writeToken,
        signal: requested.signal,
      })
        .then((value) => parseWire(commanderDeckValidationResponseSchema, value))
        .then((parsed) => assertValidationResponseTarget(parsed, deckId, savedVersionId));
      setPresented({ ...target, response });
    } catch (error) {
      if ((error as Error).name !== "AbortError") setPresented({ ...target, failed: true });
    } finally {
      if (manualRequest.current === requested) manualRequest.current = null;
      setChecking(false);
      // The Validate button (or the dialog's opener) is gone by now; keep keyboard focus in the summary.
      if (!document.activeElement || document.activeElement === document.body)
        summary.current?.querySelector<HTMLElement>(".deck-save-state")?.focus();
    }
  };

  const hasCommander = entries.some((entry) => entry.board === "commander");
  const incompleteReasons: string[] = [];
  if (!hasCommander) incompleteReasons.push("Set a Commander");
  if (playableQuantity < 100) {
    const missing = 100 - playableQuantity;
    incompleteReasons.push(`${missing} more ${missing === 1 ? "card" : "cards"}`);
  }
  const modernStatus = modern
    ? modernHeaderStatus(
        legality?.versionId === versionId && saveState === "idle" && storedSignature.current.signature === signature
          ? legality.response
          : undefined,
        playableQuantity,
      )
    : undefined;
  const incomplete = modernStatus ? modernStatus.state === "in-progress" : playableQuantity < 100 || !hasCommander;
  const shown =
    presented?.deckId === deckId && presented.versionId === versionId && presented.signature === signature
      ? presented
      : stored && saveState === "idle" && storedSignature.current.signature === signature
        ? { deckId, versionId, signature, response: stored }
        : null;
  const evaluated =
    shown?.response?.state === "evaluated" &&
    shown.response.deckVersionId === shown.versionId &&
    shown.response.result.format === format
      ? shown.response.result
      : undefined;
  // Only the definitive Invalid status has a list; incomplete, checking and unknown keep the line alone (D127).
  const issueSentences = modernStatus
    ? modernStatus.state === "invalid"
      ? modernStatus.reasons
      : []
    : evaluated?.state === "invalid" && !checking && !incomplete
      ? evaluated.issues
          .filter((issue) => definitiveIssues.has(issue))
          .map((issue) => validationIssueSentence(issue, evaluated.issueOracleIds, entries))
      : [];
  const passiveEvaluated =
    stored?.result ??
    (loadState.state === "ready" &&
    loadState.response.state === "evaluated" &&
    loadState.response.deckVersionId === versionId &&
    loadState.response.result.format === format
      ? loadState.response.result
      : undefined);
  const provenance =
    stored ??
    (loadState.state === "ready" && loadState.response.state === "evaluated" ? loadState.response : undefined);
  // A previous version's response must not paint a hint while the new fetch is in flight.
  const partnerHint =
    !modern && provenance?.deckVersionId === versionId
      ? displayedPartnerHint(provenance.commanderPartnerHint, entries, saveState)
      : undefined;
  const noFormat = format === "no-format";
  const noFormatReasons =
    loadState.state === "error" || (loadState.state === "ready" && loadState.response.state === "unavailable")
      ? ["Card data could not be checked."]
      : (passiveEvaluated?.issues ?? []).flatMap((issue) => (issueCopy[issue] ? [issueCopy[issue]!] : []));
  let status: HeaderStatus;
  if (modernStatus) {
    status = modernStatus;
  } else if (noFormat) {
    status = {
      label: "No format",
      state: "unknown",
      detail: "No format rules are applied.",
      reasons: noFormatReasons,
      showDetail: noFormatReasons.length > 0,
    };
  } else if (incomplete) {
    status = {
      label: "Not legal yet",
      state: "in-progress",
      detail: incompleteReasons.join(" · "),
      reasons: incompleteReasons,
      showDetail: false,
    };
  } else if (checking) {
    status = {
      label: "Checking",
      state: "checking",
      detail: "Checking this saved version's construction facts…",
      reasons: ["Checking this saved version's construction facts…"],
      showDetail: false,
    };
  } else if (!shown) {
    status = {
      label: "",
      state: "checking",
      detail: "Press Validate to check this saved version.",
      reasons: [],
      showDetail: false,
    };
  } else if (shown.failed) {
    status = {
      label: "Unknown",
      state: "unknown",
      detail: "Validation could not be checked.",
      reasons: ["Validation could not be checked."],
      showDetail: true,
    };
  } else if (evaluated) {
    status = {
      label:
        evaluated.state === "invalid" && issueSentences.length > 0
          ? `Not legal · ${issueSentences.length} ${issueSentences.length === 1 ? "issue" : "issues"}`
          : stateCopy[evaluated.state].label,
      state: evaluated.state,
      detail: validationDetail(evaluated.state, evaluated.issues),
      reasons: validationReasons(evaluated.state, evaluated.issues),
      showDetail: evaluated.state === "invalid" || evaluated.state === "unknown",
    };
  } else {
    status = {
      label: "Unknown",
      state: "unknown",
      detail: "Card data could not be checked.",
      reasons: ["Card data could not be checked."],
      showDetail: true,
    };
  }
  const issueResult = noFormat ? passiveEvaluated : evaluated;
  const showValidate =
    !opening && !checking && needsValidation({ format, playableQuantity, hasCommander, validated: !!shown });
  const price = deckPricePresentation(priceSummary);
  const showPrice = price.state !== "unavailable";
  const bracketText = noFormat || modern ? "" : bracketLabel(estimate);
  const bracketValue = noFormat || modern ? undefined : bracketNumber(estimate);
  // The popover stays counts-only; the Stats box lists the card names (#1407).
  const bracketRows =
    noFormat || modern ? [] : bracketBreakdown(estimate).map(([label, count]) => [label, count] as [string, number]);
  const stale = saveState !== "idle";
  // #1674: only a held draft (not an autosave in flight) differs from the saved revision.
  const held = saveState === "unsaved" || saveState === "failed";
  const busy = loading || checking || saveState === "waiting" || saveState === "saving";
  const saveText = loading
    ? "Refreshing deck…"
    : saveState === "waiting"
      ? "Saving…"
      : saveState === "unsaved"
        ? "Unsaved changes"
        : saveState === "saving"
          ? "Saving deck changes…"
          : saveState === "failed"
            ? "Changes not saved"
            : "All changes saved";

  const statusHeading = noFormat
    ? "Card data issues"
    : status.state === "invalid"
      ? "Why this deck is not legal"
      : "Why validation is unknown";
  const statusPopover = status.showDetail ? (
    <DeckPopover
      ariaLabel={statusHeading}
      trigger={status.label}
      triggerClassName="deck-validation-state-trigger validation-text-action"
      panelClassName="deck-validation-popover"
    >
      {(close) => (
        <>
          <strong className="deck-bracket-popover-heading">{statusHeading}</strong>
          <ul className="deck-validation-reasons">
            {status.reasons.map((reason) => {
              const issue = issueResult?.issues.find((candidate) => issueCopy[candidate] === reason);
              const fix = issue && validationFixDestination(issue, entries);
              const cards = validationIssueCards(issue, issueResult?.issueOracleIds, entries);
              return (
                <li key={reason}>
                  <strong>{reason}</strong>
                  {fix && (
                    <button
                      type="button"
                      className="validation-text-action deck-validation-fix"
                      onClick={() => {
                        close();
                        if (fix.kind === "settings") openCardDataSettings();
                        else focusDeckEntryRow(fix.entryId);
                      }}
                    >
                      Fix now
                    </button>
                  )}
                  {cards.length > 0 && (
                    <span className="deck-validation-reason-cards">
                      {cards.map((card) => (
                        <button
                          type="button"
                          className="deck-legality-card"
                          key={card.entryId}
                          onClick={() => {
                            close();
                            focusDeckEntryRow(card.entryId);
                          }}
                        >
                          {card.name}
                        </button>
                      ))}
                    </span>
                  )}
                </li>
              );
            })}
          </ul>
        </>
      )}
    </DeckPopover>
  ) : null;
  const statusLabelContent =
    issueSentences.length > 1 ? (
      <button
        type="button"
        className="deck-validation-state-trigger validation-text-action"
        aria-expanded={issuesOpen}
        aria-controls={issuesId}
        onClick={() => setIssuesOpen((value) => !value)}
      >
        {status.label}
      </button>
    ) : issueSentences.length === 1 ? (
      status.label
    ) : (
      (statusPopover ?? status.label)
    );
  // The line ellipsizes this slot, so a long status never wraps or changes the summary height.
  const statusLabel =
    status.showDetail || status.label ? (
      <span className="deck-validation-state-text">{statusLabelContent}</span>
    ) : (
      status.label
    );
  const panel = (isBar: boolean) => (
    <DeckLegalityPanel
      format={format}
      entries={entries}
      deckId={deckId}
      versionId={versionId}
      revision={revision}
      savedPlayableQuantity={savedPlayableQuantity}
      reloadSignal={reloadSignal}
      reportTarget={isBar ? null : reportTarget}
      summary={{
        label: statusLabel,
        state: noFormat ? "unknown" : status.state,
        detail: status.detail,
        reasons: status.reasons,
        catalogSnapshotId: provenance?.catalogSnapshotId,
        factsSnapshotId: provenance?.factsSnapshotId,
      }}
    />
  );

  const line = (isBar: boolean) => (
    <div className="deck-validation-line" data-stale={stale}>
      <strong>{deckFormatLabels[format]}</strong>
      <span className="deck-validation-separator" aria-hidden="true">
        ·
      </span>
      <span>
        {!noFormat && !modern && playableQuantity !== 100 ? `${playableQuantity}/100` : playableQuantity} cards
        {modern && ` · ${sideboardQuantity(entries)} sideboard`}
      </span>
      {showPrice && (
        <>
          <span className="deck-validation-separator" aria-hidden="true">
            ·
          </span>
          <span className="deck-price-summary" title={price.detail}>
            {/* #1674: the price belongs to the saved revision, not the unsaved list. */}
            {held && price.state !== "checking" && `Saved revision ${revision}: `}
            {price.prefix ? (
              <>
                {price.prefix}{" "}
                <button
                  type="button"
                  className="deck-unpriced-toggle"
                  aria-expanded={unpricedOpen}
                  aria-controls={unpricedId}
                  onClick={() => setUnpricedOpen((value) => !value)}
                >
                  unpriced
                </button>
              </>
            ) : (
              price.label
            )}
          </span>
        </>
      )}
      {bracketText && !held && (
        <>
          <span className="deck-validation-separator" aria-hidden="true">
            ·
          </span>
          {bracketRows.length ? (
            <BracketPopover
              label={bracketText}
              bracket={bracketValue}
              rows={bracketRows}
              winTurn={bracketWinTurn(estimate)}
              onViewAnalysis={onViewBracketAnalysis}
            />
          ) : (
            <span className="deck-validation-bracket" data-bracket={bracketValue}>
              {bracketText}
            </span>
          )}
        </>
      )}
      <span className="deck-validation-separator" aria-hidden="true">
        ·
      </span>
      {!noFormat && incomplete ? (
        <ValidationStatusTip reasons={status.reasons}>{panel(isBar)}</ValidationStatusTip>
      ) : (
        panel(isBar)
      )}
      {showValidate && !isBar && (
        <button
          type="button"
          className="deck-validation-validate"
          onClick={() => (draftUnsaved ? setAskSave(true) : void validate())}
        >
          Validate
        </button>
      )}
      {!noFormat && partnerHint && !isBar && <CommanderPartnerHintToggle hint={partnerHint} />}
      {/* The bar copy leaves out the save notice, Validate and partner hint, so the page keeps one live region, one Validate and one partner toggle. */}
      {!isBar && (
        <>
          {(savedNotice || loading || saveState !== "idle") && (
            <span className="deck-validation-separator deck-save-separator" aria-hidden="true">
              ·
            </span>
          )}
          {/* Stable live region: its text changes; the visual notice's visibility does not gate announcements. */}
          <span className="deck-visually-hidden" role="status" aria-atomic="true">
            {saveState === "idle" && !savedNotice && !loading ? "" : saveText}
          </span>
          <span
            className={`deck-save-state deck-validation-saved${
              saveState === "idle" && !savedNotice && !loading ? " deck-save-state--announcer" : ""
            }`}
            data-save-state={saveState}
            tabIndex={-1}
          >
            {saveText}
          </span>
        </>
      )}
    </div>
  );
  return (
    <>
      <section
        ref={summary}
        className="deck-validation-summary"
        aria-label="Deck validation summary"
        aria-busy={busy}
        data-stale={stale}
        data-version-id={versionId}
      >
        {line(false)}
        {issueSentences.length > 0 && (
          <div className="deck-issues">
            <p className="deck-issues-label">Issues {issueSentences.length}</p>
            <ul className="deck-issues-list" id={issuesId}>
              {(issuesOpen ? issueSentences : issueSentences.slice(0, 1)).map((sentence, index) => (
                <li key={`${evaluated?.issues[index] ?? "issue"}:${index}`}>{sentence}</li>
              ))}
            </ul>
            {issueSentences.length > 1 && (
              <button
                type="button"
                className="deck-issues-toggle validation-text-action"
                aria-expanded={issuesOpen}
                aria-controls={issuesId}
                onClick={() => setIssuesOpen((value) => !value)}
              >
                {issuesOpen ? "Show less" : `Show ${issueSentences.length - 1} more`}
              </button>
            )}
          </div>
        )}
        {priceSummary?.state === "partial" && (
          <section className="deck-unpriced" id={unpricedId} aria-label="Unpriced cards" hidden={!unpricedOpen}>
            <p className="deck-unpriced-label">Unpriced {price.unpricedQuantity}</p>
            <ul className="deck-unpriced-list">
              {priceSummary.unpriced.map((card) => (
                <li key={card.entryId}>
                  {card.name} ×{card.quantity}
                  {(card.setCode || card.collectorNumber) &&
                    ` (${[card.setCode?.toUpperCase(), card.collectorNumber ? `#${card.collectorNumber}` : undefined]
                      .filter(Boolean)
                      .join(" ")})`}
                </li>
              ))}
            </ul>
          </section>
        )}
      </section>
      {barTarget && createPortal(line(true), barTarget)}
      {askSave && (
        <SaveAndValidateDialog
          onCancel={() => setAskSave(false)}
          onConfirm={() => {
            setAskSave(false);
            void validate(true);
          }}
        />
      )}
    </>
  );
}
