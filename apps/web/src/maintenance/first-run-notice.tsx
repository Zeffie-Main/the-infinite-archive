import { useEffect, useState } from "react";
import type { CatalogMaintenance } from "../shared/types.js";
import type { MaintenanceController } from "./useMaintenance.js";
import "./first-run-notice.css";

type FirstRunNoticeProps = Pick<MaintenanceController, "catalogMaintenance" | "startRefresh"> & {
  browserOnline: boolean;
};

/**
 * First run is the only state with no catalog and no `availability` field: the
 * legacy launcher reports the latter and a selected split store always sets it.
 */
export function isFirstRunNoticeVisible(
  health: "checking" | "available" | "empty" | "offline",
  maintenance: Pick<MaintenanceController, "statusLoaded" | "catalogMaintenance">,
): boolean {
  return (
    health === "empty" &&
    maintenance.statusLoaded &&
    maintenance.catalogMaintenance !== null &&
    maintenance.catalogMaintenance.availability === undefined
  );
}

export function emptyCatalogServiceText(refresh: CatalogMaintenance["refresh"] | null | undefined): string {
  if (refresh?.state === "running" && refresh.origin === "included") return "Setting up the card list";
  if (refresh?.state === "succeeded") return "Card list ready";
  return "No cards downloaded yet";
}

/**
 * First run has no selected store yet, so the only useful action is the one
 * catalog download that creates it. The same notice reports the build result.
 */
export function FirstRunNotice({ catalogMaintenance, startRefresh, browserOnline }: FirstRunNoticeProps) {
  const refresh = catalogMaintenance?.refresh;
  const running = refresh?.state === "running";
  const succeeded = refresh?.state === "succeeded";
  const failed = refresh?.state === "failed";
  const included = refresh?.origin === "included";
  const includedRunning = included && running;
  // The included try reports failed (or idle after an earlier attempt) with its origin.
  const includedFailed = included && !running && !succeeded;
  const downloadRunning = running && !included;
  const downloadFailed = failed && !included;
  // The shell provider marks its first-run health answer; the browser has no marker.
  const [shellRestart, setShellRestart] = useState(false);
  useEffect(() => {
    if (!succeeded) return;
    const controller = new AbortController();
    fetch("/api/health", { cache: "no-store", signal: controller.signal })
      .then((response) => {
        if (response.ok && response.headers.get("x-mtg-tool-shell") === "1") setShellRestart(true);
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [succeeded]);
  const title = succeeded
    ? "Your card list is ready"
    : includedRunning
      ? "Setting up The Infinite Archive"
      : downloadRunning
        ? "Downloading the card list"
        : includedFailed
          ? "Download the card list"
          : "Download the card list first";
  const text = succeeded
    ? shellRestart
      ? "Restarting…"
      : "Restart The Infinite Archive to finish setting up."
    : includedRunning
      ? "Unpacking the card list that came with the app. This takes about a minute and needs no internet."
      : downloadRunning
        ? "This can take a few minutes. You can leave the app open."
        : includedFailed
          ? "The card list that came with the app could not be used. Download it to get started."
          : downloadFailed
            ? `The card list could not be downloaded or set up: ${(refresh?.error ?? "the cause was not reported").replace(/[.!?]$/u, "")}. Try again.`
            : "The app needs its card list before it can save binders, decks and wishlists. Until then, you can't make changes.";
  const showOffline = !succeeded && !includedRunning && !browserOnline;
  const showButton = !succeeded && !includedRunning;
  return (
    <section className="first-run-notice" aria-labelledby="first-run-notice-title">
      <div className="first-run-notice__copy">
        <h2 id="first-run-notice-title">{title}</h2>
        <p role="status">{text}</p>
      </div>
      {showOffline && <p id="first-run-reason">You're offline. Connect to the internet to download the card list.</p>}
      {showButton && (
        <button
          type="button"
          className="first-run-notice__action"
          disabled={!browserOnline || downloadRunning}
          aria-describedby={showOffline ? "first-run-reason" : undefined}
          onClick={() => void startRefresh()}
        >
          {downloadRunning ? "Preparing…" : downloadFailed ? "Try again" : "Download the card list"}
        </button>
      )}
    </section>
  );
}
