import { useEffect, useRef, useState } from "react";
import { catalogVerificationStatusSchema, type CatalogVerificationStatus } from "@mtg-tool/shared";
import { parseWire, readApiJson, writeApiJson } from "../api/client.js";
import { catalogVerificationProgressView } from "./refresh-progress.js";
import { SettingsRow } from "./settings-row.js";

export type CatalogCheckProblem = "failed" | "unreadable" | null;

export function CatalogVerification({
  writeToken,
  active,
  onProblemChange,
}: {
  writeToken: string;
  active: boolean;
  onProblemChange?: (problem: CatalogCheckProblem) => void;
}) {
  const [status, setStatus] = useState<CatalogVerificationStatus | null>(null);
  const generation = useRef(0);
  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  useEffect(() => {
    if (!active) return;
    let mounted = true;
    async function refresh() {
      const current = ++generation.current;
      try {
        const next = parseWire(catalogVerificationStatusSchema, await readApiJson("/api/catalog/verification"));
        if (mounted && current === generation.current) {
          setStatus(next);
          setError(null);
        }
      } catch {
        if (mounted && current === generation.current) {
          setStatus(null);
          setError("Verification status is unavailable.");
        }
      }
    }
    void refresh();
    const timer = setInterval(() => void refresh(), 3000);
    return () => {
      mounted = false;
      clearInterval(timer);
    };
  }, [active]);
  async function verify() {
    generation.current++;
    setStarting(true);
    setError(null);
    try {
      await writeApiJson("/api/catalog/verification", { method: "POST", writeToken, body: {} });
      generation.current++;
      setStatus({ state: "running", completedAt: status?.completedAt ?? null });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Verification could not start.");
    } finally {
      setStarting(false);
    }
  }
  const progress = status?.state === "running" ? catalogVerificationProgressView(status.progress) : null;
  const cannotRead = error !== null && status === null;
  const problem: CatalogCheckProblem = status?.state === "failed" ? "failed" : cannotRead ? "unreadable" : null;
  useEffect(() => {
    onProblemChange?.(problem);
  }, [onProblemChange, problem]);
  useEffect(() => () => onProblemChange?.(null), [onProblemChange]);
  const statusMessage =
    error !== null && status === null
      ? "The result of the check could not be read."
      : error !== null
        ? error
        : !status
          ? "Checking…"
          : status.state === "running"
            ? "Checking the card database in the background."
            : status.state === "failed"
              ? `The check failed${status.error ? `: ${status.error.replace(/[.!?]$/u, "")}` : ""}. The app stopped using this card database. Restore a backup or rebuild it.`
              : "The card database is not damaged.";
  const disabled = !writeToken || starting || !status || status.state !== "verified";
  const disabledReason = starting
    ? "Starting the database check…"
    : !writeToken
      ? "This screen cannot make changes right now."
      : null;
  return (
    <SettingsRow
      id="catalog-verification"
      title="Card database check"
      description="The app checks that the card list is not damaged."
      notes={
        <>
          <p id="catalog-verification-status" role="status">
            {statusMessage}
          </p>
          {progress && (
            <div className="refresh-progress">
              {/* The live region carries the phase only, so record counts do not
                  re-announce on every poll. */}
              <small className="refresh-progress-phase" role="status">
                {progress.phaseLabel}
              </small>
              {/* Determinate only for the hashing phase, which measured a real
                  total; the record count has no authoritative total. */}
              {progress.determinate ? (
                <progress
                  className="refresh-progress-bar"
                  aria-label={`Card database check: ${progress.phaseLabel}`}
                  value={progress.determinate.value}
                  max={progress.determinate.maximum}
                />
              ) : (
                <progress className="refresh-progress-bar" aria-label={`Card database check: ${progress.phaseLabel}`} />
              )}
              {progress.detail && <small className="refresh-progress-detail">{progress.detail}</small>}
            </div>
          )}
          {status?.completedAt && <small>Last checked: {new Date(status.completedAt).toLocaleString()}</small>}
          {disabled && disabledReason && (
            <p id="catalog-verification-reason" className="why">
              {disabledReason}
            </p>
          )}
        </>
      }
    >
      <button
        type="button"
        className="safety-action"
        disabled={disabled}
        aria-describedby={
          disabled ? (disabledReason ? "catalog-verification-reason" : "catalog-verification-status") : undefined
        }
        onClick={() => void verify()}
      >
        {starting ? "Starting…" : "Check the database again"}
      </button>
    </SettingsRow>
  );
}
