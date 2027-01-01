import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import {
  commanderProfileCheckResponseSchema,
  commanderProfileSetupStatusSchema,
  maintenanceNextAction,
  maintenanceSourceStatus,
  type CommanderProfileActivationOutcome,
  type CommanderProfileSetupStatus,
} from "@mtg-tool/shared";
import { ApiError, parseWire, readApiJson, writeApiJson } from "../api/client.js";
import { formatDateTime, formatLocalDate } from "../shared/formatting.js";
import { SettingsRow } from "./settings-row.js";

type AvailableStatus = Extract<CommanderProfileSetupStatus, { state: "available" }>;
type ActiveSummary = NonNullable<AvailableStatus["active"]>;
type ActivationStatus = NonNullable<AvailableStatus["activation"]>;

const outcomeLabels: Record<CommanderProfileActivationOutcome, string> = {
  "not-checked": "Not checked yet on this launch.",
  applied: "Commander rules were checked and installed.",
  "already-applied": "A pending rules change finished on this launch.",
  "not-applied": "The pending rules change was not applied; the installed profile is unchanged.",
  install: "Commander rules are being installed.",
  "no-op": "Commander rules are already current for the current card data.",
  pending: "A dated rules profile is pending.",
  older: "The installed rules are newer than the rule set included with the app.",
  ambiguous: "Two equally dated rules candidates disagree; nothing was changed.",
  "clock-invalid": "The system clock is behind the last accepted check; nothing was changed.",
  refuse: "The rules check was refused; the installed profile is unchanged.",
  failed: "The last rules check failed; the installed profile is unchanged.",
};

const reasonLabels: Record<string, string> = {
  "activation-upgrade-required": "This app data needs an update before rules can change automatically.",
  "activation-pending": "A previous rules change still needs to finish. Restart the app to complete it.",
  "activation-stale": "The card data changed during the check. Check again.",
  "resolution-unavailable": "The dated rules could not be matched to the current card data.",
  "facts-unavailable": "Commander card facts are unavailable.",
  "catalog-unavailable": "Card data is unavailable.",
  "catalog-review-unavailable": "Card data review is unavailable.",
  "candidate-unavailable": "No rule set included with the app is available.",
  "candidate-invalid": "The rule set included with the app could not be read.",
  "ambiguous-candidates": "Equally dated rules disagree.",
  "maintenance-running": "Another maintenance task is running. Check again when it finishes.",
  "backward-clock": "The system clock is behind the last accepted check.",
  "invalid-date": "The system clock is not a valid date.",
  "stale-pins": "The card data changed during the check. Check again.",
  "activation-failed": "The rules check could not finish. The installed profile is unchanged.",
  "activation-write-refused": "The rules change was refused. The installed profile is unchanged.",
  "activation-evidence-invalid": "Stored activation evidence is inconsistent. Restart the app or restore the catalog.",
  "malformed-stored-profile": "The stored rules profile is malformed. Restore or rebuild the catalog.",
  "scryfall-archive-missing": "The Scryfall card data download is unavailable. The installed rules are unchanged.",
  "scryfall-archive-hash-mismatch":
    "The downloaded card data did not match its fingerprint, so nothing changed. The installed rules are unchanged.",
  "scryfall-archive-invalid": "The Scryfall card data is incomplete or unreadable. The installed rules are unchanged.",
  "scryfall-banned-name-unresolved":
    "A banned card name did not match exactly one card. The installed rules are unchanged.",
  "scryfall-candidate-invalid": "The derived Commander rules are invalid. The installed rules are unchanged.",
};

function isScryfallProfile(sources: ActiveSummary["sources"]): boolean {
  return sources.some((source) => source.kind === "scryfall-oracle-cards");
}

// Check outcomes that leave an accepted profile behind, so their check time is
// a usable freshness observation. A newer dated source or an unapplied pending
// change is stale by definition; these need a decision or capability.
const observedOutcomes = new Set<CommanderProfileActivationOutcome>([
  "applied",
  "already-applied",
  "no-op",
  "older",
  "pending",
  "not-applied",
]);
const staleOutcomes = new Set<CommanderProfileActivationOutcome>(["pending", "not-applied"]);
const blockedOutcomes = new Set<CommanderProfileActivationOutcome>(["failed", "refuse", "ambiguous", "clock-invalid"]);

function describeActivation(activation: ActivationStatus): string {
  const pending = activation.pending ? ` Next dated rules: ${activation.pending.effectiveDate}.` : "";
  return `${outcomeLabels[activation.outcome]}${pending}`;
}

function activationReason(reason: string | null): string | null {
  return reason ? (reasonLabels[reason] ?? `Check reason: ${reason}.`) : null;
}

type StatusState =
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "ready"; status: CommanderProfileSetupStatus };

function describeError(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error) return error.message;
  return "The request could not be completed.";
}

function SourceList({ sources }: { sources: ActiveSummary["sources"] }) {
  return (
    <ul className="commander-profile-sources-list">
      {sources.map((source, index) => (
        <li key={`${source.kind}:${source.url}:${index}`}>
          <div>
            <strong>{source.kind}</strong>
          </div>
          <div className="commander-profile-source-url">{source.url}</div>
          <small>
            Declared effective {source.declaredEffectiveDate} · downloaded{" "}
            <time dateTime={source.retrievedAt}>{formatDateTime(source.retrievedAt)}</time> · fingerprint{" "}
            <code style={{ overflowWrap: "anywhere", whiteSpace: "normal" }}>{source.contentSha256}</code>
          </small>
        </li>
      ))}
    </ul>
  );
}

export function CommanderProfileControls({
  browserOnline,
  writeToken,
  writerBusy,
  factsSnapshotId = null,
  onProfileSettled,
  cardDataDate = null,
  panelNotice,
  children,
}: {
  browserOnline: boolean;
  writeToken: string;
  writerBusy: boolean;
  factsSnapshotId?: string | null;
  onProfileSettled?: () => void;
  cardDataDate?: string | null;
  panelNotice?: ReactNode;
  children?: ReactNode;
}) {
  const [statusState, setStatusState] = useState<StatusState>({ kind: "loading" });
  const [activationBusy, setActivationBusy] = useState<"check" | null>(null);
  const [activationError, setActivationError] = useState<string | null>(null);

  const statusRequest = useRef(0);
  const statusController = useRef<AbortController | null>(null);

  const loadStatus = useCallback(() => {
    statusController.current?.abort();
    const controller = new AbortController();
    const request = ++statusRequest.current;
    statusController.current = controller;
    setStatusState({ kind: "loading" });
    readApiJson<unknown>("/api/commander-profile/status", { signal: controller.signal })
      .then((value) => parseWire(commanderProfileSetupStatusSchema, value))
      .then((status) => {
        if (controller.signal.aborted || request !== statusRequest.current) return;
        setStatusState({ kind: "ready", status });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted || request !== statusRequest.current) return;
        setStatusState({ kind: "error", message: describeError(error) });
      });
  }, []);

  useEffect(() => {
    loadStatus();
    return () => {
      statusController.current?.abort();
      statusRequest.current += 1;
    };
  }, [loadStatus, factsSnapshotId, writeToken, browserOnline, writerBusy]);

  const canStart = browserOnline && Boolean(writeToken) && !writerBusy;

  const status = statusState.kind === "ready" ? statusState.status : null;
  const active: ActiveSummary | null = status?.active ?? null;
  const activation = status?.activation ?? null;
  const busy = activationBusy !== null;
  // The freshness observation is the last successful check; the installed
  // profile's own install time and source retrieval are shown beside it.
  const profileFailure =
    status?.state === "unavailable"
      ? "The app can't read its Commander rules here."
      : activation && blockedOutcomes.has(activation.outcome)
        ? (activationReason(activation.reason) ?? outcomeLabels[activation.outcome])
        : null;
  const sourceStatus = maintenanceSourceStatus({
    lastSuccessAt: activation && observedOutcomes.has(activation.outcome) ? activation.lastCheckedAt : null,
    now: Date.now(),
    failure: profileFailure,
    newerSourceKnown: activation !== null && staleOutcomes.has(activation.outcome),
  });
  const lastRetrievedAt =
    active?.sources.reduce<string | null>((latest, source) => {
      const parsed = Date.parse(source.retrievedAt);
      return Number.isFinite(parsed) && (latest === null || parsed > Date.parse(latest)) ? source.retrievedAt : latest;
    }, null) ?? null;

  const checkNow = useCallback(async () => {
    if (!canStart || activationBusy) return;
    setActivationBusy("check");
    setActivationError(null);
    try {
      const value = await writeApiJson<unknown>("/api/commander-profile/check", {
        method: "POST",
        writeToken,
        body: {},
      });
      parseWire(commanderProfileCheckResponseSchema, value);
      loadStatus();
    } catch (error) {
      setActivationError(describeError(error));
      loadStatus();
    } finally {
      setActivationBusy(null);
      onProfileSettled?.();
    }
  }, [activationBusy, canStart, loadStatus, onProfileSettled, writeToken]);

  const statusTitle =
    statusState.kind === "loading"
      ? "Checking the Commander rules…"
      : statusState.kind === "error"
        ? "Commander rules status is unknown"
        : status?.state === "unavailable"
          ? "Commander rules are not available"
          : sourceStatus.freshness === "current"
            ? "Rules are up to date"
            : sourceStatus.freshness === "stale"
              ? "Rules are out of date"
              : sourceStatus.freshness === "blocked"
                ? "Rules check failed"
                : "Rules have not been checked yet";
  const checkDisabled = !canStart || busy;
  const checkDisabledReason = busy
    ? "Checking the rules now…"
    : !browserOnline
      ? "You're offline. Connect to the internet to check the rules."
      : !writeToken
        ? "This screen cannot make changes right now."
        : writerBusy
          ? "Wait until the running update, backup or check has finished."
          : null;
  const modernDate =
    cardDataDate && Number.isFinite(Date.parse(cardDataDate)) ? `, list of ${formatLocalDate(cardDataDate)}` : "";
  const modernText = `The card pool and banned list follow your card updates${modernDate}.`;
  const panelFailure = profileFailure ?? (statusState.kind === "error" ? statusState.message : null) ?? activationError;

  return (
    <>
      <div className="settings-panel" data-settings-panel="rules">
        <SettingsRow
          id="commander-rules"
          title={
            <>
              <span
                className={`settings-dot${sourceStatus.freshness === "current" ? "" : " settings-dot--off"}`}
                aria-hidden="true"
              />
              <span>{statusTitle}</span>
            </>
          }
          description={
            status && active
              ? `Banned list of ${formatLocalDate(active.effectiveDate)}.`
              : status
                ? "No rules installed yet."
                : undefined
          }
          notes={
            <>
              {panelFailure && <p className="safety-error">{panelFailure}</p>}
              {activationError && activationError !== panelFailure && <p className="safety-error">{activationError}</p>}
              {status?.state === "available" && checkDisabled && checkDisabledReason && (
                <p id="commander-check-reason" className="why">
                  {checkDisabledReason}
                </p>
              )}
              {panelNotice}
            </>
          }
        >
          {statusState.kind === "error" && (
            <button type="button" className="safety-action safety-action--quiet" onClick={() => loadStatus()}>
              Try again
            </button>
          )}
          {status?.state === "available" && (
            <button
              type="button"
              className="safety-action"
              aria-describedby={checkDisabled && checkDisabledReason ? "commander-check-reason" : undefined}
              disabled={checkDisabled}
              onClick={() => void checkNow()}
            >
              {activationBusy === "check" ? "Checking…" : "Check now"}
            </button>
          )}
        </SettingsRow>
        <SettingsRow id="modern-rules" title="Modern" description={modernText} />
      </div>
      <details className="settings-details">
        <summary>Troubleshooting</summary>
        <article id="commander-profile-setup" className="commander-profile-details">
          <h4>Commander rules profile</h4>
          <p>
            Commander rules update automatically from a rule set that comes with the app or from card data when the app
            opens and after each card update. Check now is for troubleshooting.
          </p>

          {status && (
            <p data-source-freshness={sourceStatus.freshness} data-source-status="commander-profile">
              Last updated{" "}
              {active ? (
                <>
                  <time dateTime={active.installedAt}>{formatDateTime(active.installedAt)}</time> from{" "}
                  {active.sources.map((source) => source.kind).join(", ")}
                  {lastRetrievedAt ? (
                    <>
                      {" "}
                      (retrieved <time dateTime={lastRetrievedAt}>{formatDateTime(lastRetrievedAt)}</time>)
                    </>
                  ) : (
                    " (retrieval time unknown)"
                  )}
                </>
              ) : (
                "Unknown"
              )}{" "}
              · Next: {maintenanceNextAction(sourceStatus.freshness, "Check now")}
            </p>
          )}

          {activation && (
            <div className="commander-profile-activation">
              <p role="status">{describeActivation(activation)}</p>
              {activation.reason && <small className="safety-error">{activationReason(activation.reason)}</small>}
              {active && (
                <small>
                  {isScryfallProfile(active.sources) ? (
                    <>
                      Active rules: per Scryfall card data of{" "}
                      <time dateTime={active.effectiveDate}>{active.effectiveDate}</time> from{" "}
                      {active.sources.map((source) => source.kind).join(", ")}.
                    </>
                  ) : (
                    <>
                      Active rules dated <time dateTime={active.effectiveDate}>{active.effectiveDate}</time> from{" "}
                      {active.sources.map((source) => source.kind).join(", ")}.
                    </>
                  )}
                </small>
              )}
              {activation.lastCheckedAt && (
                <small>
                  Last checked{" "}
                  <time dateTime={activation.lastCheckedAt}>{formatDateTime(activation.lastCheckedAt)}</time>.
                </small>
              )}
            </div>
          )}
          {activationError && (
            <small className="safety-error" role="alert">
              {activationError}
            </small>
          )}

          {statusState.kind === "loading" && <small role="status">Checking Commander profile status…</small>}
          {statusState.kind === "error" && (
            <small className="safety-error" role="alert">
              {statusState.message}
            </small>
          )}

          {status && status.state === "unavailable" && (
            <small className="safety-error" role="status">
              Commander profile storage is unavailable on this service.
            </small>
          )}

          {active && (
            <>
              <p>
                <strong>Installed profile</strong>
              </p>
              <ul className="commander-profile-provenance">
                <li>
                  Profile ID: <code style={{ overflowWrap: "anywhere", whiteSpace: "normal" }}>{active.profileId}</code>
                </li>
                <li>
                  {isScryfallProfile(active.sources) ? "Scryfall data date" : "Effective date"}:{" "}
                  <time dateTime={active.effectiveDate}>{active.effectiveDate}</time>
                  {isScryfallProfile(active.sources) && " (per Scryfall card data)"}
                </li>
                <li>
                  Installed: <time dateTime={active.installedAt}>{formatDateTime(active.installedAt)}</time>
                </li>
                <li>Banned cards: {active.bannedCardCount}</li>
                <li>Conditional restrictions: {active.conditionalRestrictionCount}</li>
              </ul>
              <details className="commander-profile-sources">
                <summary>Where the rules came from</summary>
                <dl>
                  <div>
                    <dt>File fingerprint (SHA-256)</dt>
                    <dd>
                      <code style={{ overflowWrap: "anywhere", whiteSpace: "normal" }}>{active.artifactSha256}</code>
                    </dd>
                  </div>
                  <div>
                    <dt>Saved card-list version</dt>
                    <dd>
                      <code style={{ overflowWrap: "anywhere", whiteSpace: "normal" }}>
                        {active.catalogSourceSnapshotId}
                      </code>
                    </dd>
                  </div>
                  <div>
                    <dt>Saved rules-facts version</dt>
                    <dd>
                      {active.factsSourceSnapshotId ? (
                        <code style={{ overflowWrap: "anywhere", whiteSpace: "normal" }}>
                          {active.factsSourceSnapshotId}
                        </code>
                      ) : (
                        "None saved"
                      )}
                    </dd>
                  </div>
                </dl>
                <SourceList sources={active.sources} />
              </details>
              <small>
                {isScryfallProfile(active.sources)
                  ? "This dated profile follows Scryfall's card data date."
                  : "This dated profile follows the installed card data."}
              </small>
            </>
          )}
          {children}
        </article>
      </details>
    </>
  );
}
