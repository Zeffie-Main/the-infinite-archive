import {
  type PictureSelection,
  type CommanderFactsStatusResponse,
  maintenanceNextAction,
  maintenanceSourceStatus,
} from "@mtg-tool/shared";
import { useEffect, useRef, useState } from "react";
import type { SettingsSection } from "../navigation.js";
import { ruleBookHash } from "../navigation.js";
import { formatDateTime, formatFileSize, formatProvider } from "../shared/formatting.js";
import { SheetActions, SheetDialog } from "../shared/sheet.js";
import type { BackupMaintenance, CatalogMaintenance, MediaMaintenance } from "../shared/types.js";
import { BackupCapacitySummary, BackupDestinationDialog } from "./backup-destination.js";
import { AutomaticBackupControls } from "./automatic-backup-controls.js";
import { BackupReplacementControls } from "./backup-replacement.js";
import { backupLocationNoticeFor } from "./backup-replacement-view.js";
import { CatalogAutoRefreshControl } from "./catalog-auto-refresh-control.js";
import { CatalogVerification, type CatalogCheckProblem } from "./catalog-verification.js";
import { useCollectionMaintenanceTargets } from "./collection-maintenance-targets.js";
import { CommanderProfileControls } from "./commander-profile-controls.js";
import { ManagedStorageControls } from "./managed-storage-controls.js";
import { backupPhaseView, backupRunningDetail, catalogRefreshProgressView } from "./refresh-progress.js";
import { usePictureSelection } from "./picture-selection.js";
import { SettingsRow } from "./settings-row.js";
import {
  isManagedStorageRunning,
  type MaintenanceStatusFailure,
  type MaintenanceStatusFailures,
  type ManagedEnrollmentMaintenance,
  type ManagedStorageMaintenance,
  type PictureRemoval,
} from "./useMaintenance.js";

function pictureRemovalMessage({ removed, bytes, kept }: PictureRemoval): string {
  const base =
    removed > 0
      ? `${removed.toLocaleString()} ${removed === 1 ? "picture" : "pictures"} removed (${formatFileSize(bytes)}).`
      : kept > 0
        ? "Nothing removed."
        : "No saved pictures to remove.";
  if (kept === 0) return base;
  return `${base} ${kept.toLocaleString()} ${
    kept === 1 ? "stays because a deck or binder uses it." : "stay because a deck or binder uses them."
  }`;
}

function statusFailureNote(section: string, failure: MaintenanceStatusFailure | null): string | null {
  if (failure === "stale") return `${section} status could not be refreshed. Showing the last value read.`;
  if (failure === "unknown") return `${section} status could not be read. It is unknown.`;
  return null;
}

const DECK_DATA_LABELS = {
  cards: "card list",
  tags: "card roles",
  refs: "example decks",
  "forge-lists": "Forge lists",
  boosters: "booster lists",
  rulings: "card rulings",
} as const;

export function MaintenancePanel({
  operationMessage,
  catalogMaintenance,
  rulesMaintenance,
  onStartRulesRefresh,
  onCancelRulesRefresh,
  backupMaintenance,
  mediaMaintenance,
  statusFailures,
  statusLoaded,
  managedStorage,
  managedStorageStartPending,
  managedStorageCancelPending,
  managedEnrollment,
  managedEnrollmentPending,
  writeToken,
  browserOnline,
  collectionActiveSnapshotId,
  collectionReloadSignal = 0,
  renamedBinder = null,
  onStartRefresh,
  onCancelRefresh,
  onCommanderProfileSettled,
  catalogCheckPending,
  onCheckCatalog,
  onStartBackup,
  onStartMediaHydration,
  onCancelMediaHydration,
  onRemoveMediaPictures,
  onStartStorageObservation,
  onCancelStorageObservation,
  onRefreshStorageStatus,
  onEnrollManagedReplacement,
  onUnenrollManagedReplacement,
  onRefreshEnrollmentStatus,
  view,
}: {
  operationMessage: string;
  catalogMaintenance: CatalogMaintenance | null;
  rulesMaintenance?: CommanderFactsStatusResponse | null;
  onStartRulesRefresh?: () => Promise<void>;
  onCancelRulesRefresh?: () => Promise<void>;
  backupMaintenance: BackupMaintenance | null;
  mediaMaintenance: MediaMaintenance | null;
  statusFailures: MaintenanceStatusFailures;
  statusLoaded: boolean;
  managedStorage: ManagedStorageMaintenance;
  managedStorageStartPending: boolean;
  managedStorageCancelPending: boolean;
  managedEnrollment: ManagedEnrollmentMaintenance;
  managedEnrollmentPending: boolean;
  writeToken: string;
  browserOnline: boolean;
  collectionActiveSnapshotId: string | null;
  collectionReloadSignal?: number;
  renamedBinder?: { collectionId: string; displayName: string } | null;
  onStartRefresh: () => Promise<void>;
  onCancelRefresh: () => Promise<void>;
  onCommanderProfileSettled?: () => void;
  catalogCheckPending: boolean;
  onCheckCatalog: () => Promise<void>;
  onStartBackup: (destinationReviewId?: string, persistDestination?: boolean) => Promise<boolean>;
  onStartMediaHydration: (selection: PictureSelection) => Promise<void>;
  onCancelMediaHydration: () => Promise<void>;
  onRemoveMediaPictures: (selection: PictureSelection) => Promise<PictureRemoval>;
  onStartStorageObservation: () => Promise<void>;
  onCancelStorageObservation: () => Promise<void>;
  onRefreshStorageStatus: () => Promise<void>;
  onEnrollManagedReplacement: () => Promise<boolean>;
  onUnenrollManagedReplacement: () => Promise<boolean>;
  onRefreshEnrollmentStatus: () => Promise<void>;
  view: SettingsSection | null;
}) {
  const [backupDestinationOpen, setBackupDestinationOpen] = useState(false);
  const [removePicturesOpen, setRemovePicturesOpen] = useState(false);
  const [pictureRemoval, setPictureRemoval] = useState<
    | { key: string; state: "running" }
    | { key: string; state: "succeeded"; result: PictureRemoval }
    | { key: string; state: "failed"; message: string }
    | null
  >(null);
  const pictureRemovalGeneration = useRef(0);
  const [catalogCheckProblem, setCatalogCheckProblem] = useState<CatalogCheckProblem>(null);
  const [catalogDetailsOpen, setCatalogDetailsOpen] = useState(false);
  const previousCatalogCheckProblem = useRef<CatalogCheckProblem>(null);
  useEffect(() => {
    if (catalogCheckProblem && !previousCatalogCheckProblem.current) setCatalogDetailsOpen(true);
    previousCatalogCheckProblem.current = catalogCheckProblem;
  }, [catalogCheckProblem]);
  const [rulesRefreshPending, setRulesRefreshPending] = useState(false);
  const rulesRefreshPendingRef = useRef(false);
  const startRulesRefreshOnce = async () => {
    if (rulesRefreshPendingRef.current || !onStartRulesRefresh) return;
    rulesRefreshPendingRef.current = true;
    setRulesRefreshPending(true);
    try {
      await onStartRulesRefresh();
    } finally {
      rulesRefreshPendingRef.current = false;
      setRulesRefreshPending(false);
    }
  };
  // A detail view mounts the first time it is opened and then stays mounted, so
  // its form state, drafts, target selection and nested review survive Close,
  // Back and navigation between views.
  const [mountedDetails, setMountedDetails] = useState<Partial<Record<SettingsSection, boolean>>>({});
  const { target: collectionTarget, picker: collectionPicker } = useCollectionMaintenanceTargets(
    collectionReloadSignal,
    collectionActiveSnapshotId,
    renamedBinder,
  );
  useEffect(() => {
    if (view !== "backups") setBackupDestinationOpen(false);
    if (!view) return;
    setMountedDetails((current) => (current[view] ? current : { ...current, [view]: true }));
  }, [view]);
  const showDetail = (name: SettingsSection) => view === name || mountedDetails[name];
  const backupJob = backupMaintenance?.backup;
  // A failed run's folder is not where backups are kept, so the saved folder wins then.
  const shownBackupFolder =
    (backupJob?.state === "failed" ? undefined : backupJob?.destinationDirectory) ??
    backupMaintenance?.configuredDirectory ??
    backupJob?.destinationDirectory;
  const enrollmentStatus = managedEnrollment.status?.supported ? managedEnrollment.status : null;
  const lastVerifiedAt =
    (backupJob?.state === "succeeded" ? backupJob.completedAt : undefined) ?? enrollmentStatus?.lastVerifiedAt;
  // Only for the folder this panel shows, so the warning and the path always describe the same folder.
  const backupLocationWarning = backupLocationNoticeFor(managedEnrollment.status, shownBackupFolder);

  // A storage observation is a service-side maintenance job too: the API refuses
  // other writer starts while it runs, so every existing start control reflects
  // that same single-writer state.
  const storageObservationRunning = isManagedStorageRunning(managedStorage);
  const writerBusy =
    rulesMaintenance?.refresh.state === "running" ||
    catalogMaintenance?.refresh.state === "running" ||
    backupMaintenance?.backup.state === "running" ||
    storageObservationRunning;
  const rulesProgress =
    rulesMaintenance?.refresh.state === "running"
      ? catalogRefreshProgressView(rulesMaintenance.refresh.progress, rulesMaintenance.refresh.startedAt, Date.now())
      : null;
  // Only rendered while a refresh is actually running, and only from a progress
  // record the service published for it, so a finished refresh never shows one.
  const refreshProgress =
    catalogMaintenance?.refresh.state === "running"
      ? catalogRefreshProgressView(
          catalogMaintenance.refresh.progress,
          catalogMaintenance.refresh.startedAt,
          Date.now(),
        )
      : null;
  const backupPhase = backupPhaseView(backupMaintenance?.backup.phase);
  const deckDataRunning =
    catalogMaintenance?.refresh.state === "running" && catalogMaintenance.refresh.deckData?.state === "running";
  const deckDataFailed =
    catalogMaintenance?.refresh.state === "succeeded" && catalogMaintenance.refresh.deckData?.state === "failed";
  const deckDataSources =
    catalogMaintenance?.refresh.state === "succeeded" && catalogMaintenance.refresh.deckData?.state === "done"
      ? catalogMaintenance.refresh.deckData.sources
      : [];
  const keptDeckData = deckDataSources
    .filter((row) => row.status === "kept")
    .map((row) => DECK_DATA_LABELS[row.source]);
  const missingDeckData = deckDataSources
    .filter((row) => row.status === "missing")
    .map((row) => DECK_DATA_LABELS[row.source]);
  // A newer source the check observed makes the accepted catalog stale without a
  // download; the persisted check time is shown beside the freshness line.
  const catalogCheck = catalogMaintenance?.check ?? null;
  // The card catalog's last successful refresh is the retrieval the store
  // recorded; the provider's own date is shown beside it and never inferred.
  const catalogStatus = maintenanceSourceStatus({
    lastSuccessAt: catalogMaintenance?.active?.retrievedAt ?? null,
    now: Date.now(),
    failure:
      catalogMaintenance?.refresh.state === "failed"
        ? (catalogMaintenance.refresh.error ?? "The last catalog refresh failed.")
        : null,
    newerSourceKnown: catalogCheck?.result === "update-available",
  });

  const catalogFailed = catalogMaintenance?.refresh.state === "failed";
  const catalogTitle = !statusLoaded
    ? "Checking your card list…"
    : catalogMaintenance?.refresh.state === "running"
      ? "Updating your cards…"
      : statusFailures.catalog === "unknown"
        ? "Card update status is unknown"
        : catalogStatus.freshness === "current"
          ? "Your cards are up to date"
          : catalogFailed
            ? "Your last card update failed"
            : catalogStatus.freshness === "stale"
              ? "Your cards are out of date"
              : catalogMaintenance?.active
                ? "Card update status is unknown"
                : "No card list yet";
  const catalogDescription =
    !statusLoaded || statusFailures.catalog === "unknown" ? null : catalogMaintenance?.active || catalogFailed ? (
      <span data-source-freshness={catalogStatus.freshness} data-source-status="card-catalog">
        {catalogMaintenance?.active && catalogStatus.lastSuccessAt ? (
          <>
            Last updated{" "}
            <time dateTime={catalogStatus.lastSuccessAt}>{formatDateTime(catalogStatus.lastSuccessAt)}</time>.
          </>
        ) : (
          "No card list is installed."
        )}
      </span>
    ) : (
      <span>No card list is installed.</span>
    );

  const updateDisabled = !browserOnline || !writeToken || writerBusy;
  const updateDisabledReason = !browserOnline
    ? "You're offline. Connect to the internet to update your cards."
    : !writeToken
      ? "This screen cannot make changes right now."
      : writerBusy
        ? "Wait until the running update, backup or check has finished."
        : null;
  const checkDisabled = !browserOnline || !writeToken || writerBusy || catalogCheckPending;
  const catalogRunning = catalogMaintenance?.refresh.state === "running";
  const checkDisabledReason = !browserOnline
    ? "You're offline. Connect to the internet to check for updates."
    : !writeToken
      ? "This screen cannot make changes right now."
      : writerBusy && !catalogRunning
        ? "Wait until the running update, backup or check has finished."
        : null;

  const backupState = backupJob?.state;
  const backupRunning = backupState === "running";
  const backupFailed = backupState === "failed";
  const hasVerifiedBackup = backupState === "succeeded" || lastVerifiedAt != null;
  const backupTitle = backupRunning
    ? "Backing up…"
    : backupFailed
      ? "Backup failed"
      : statusFailures.backup === "unknown"
        ? "Backup status is unknown"
        : !statusLoaded
          ? "Checking backup status…"
          : hasVerifiedBackup
            ? "Your backup is ready"
            : "No backup yet";
  const backupDescription = backupRunning
    ? null
    : backupFailed
      ? backupMaintenance?.backup.capacity
        ? "The backup folder does not have enough free space."
        : backupMaintenance?.backup.error
      : statusFailures.backup === "unknown"
        ? "Backup status could not be read. It is unknown."
        : !statusLoaded
          ? "Checking backup status…"
          : backupState === "succeeded"
            ? `Made and checked ${backupJob?.completedAt ? formatDateTime(backupJob.completedAt) : "date unknown"}.`
            : hasVerifiedBackup && lastVerifiedAt
              ? `Last good backup: ${formatDateTime(lastVerifiedAt)}.`
              : "No backup yet. Making one takes a few minutes.";
  const backupDisabled = !writeToken || writerBusy;
  const backupDisabledReason = !writeToken
    ? "This screen cannot make changes right now."
    : writerBusy && !backupRunning
      ? "Wait until the running update, backup or check has finished."
      : null;
  const backupDescribedBy = !backupDisabled
    ? undefined
    : backupRunning && !backupDisabledReason
      ? "backup-progress-status"
      : backupDisabledReason
        ? "backup-reason"
        : undefined;
  const folderDisabled = !writeToken || writerBusy;
  const folderDisabledReason = !writeToken
    ? "This screen cannot make changes right now."
    : writerBusy
      ? "Wait until the running update, backup or check has finished."
      : null;
  const pictures = usePictureSelection(
    view === "collection-images" &&
      Boolean(mediaMaintenance?.cache.configured) &&
      mediaMaintenance?.hydrate.state !== "running",
    collectionTarget,
  );
  const pictureSelectionKey = JSON.stringify(pictures.selection ?? null);
  useEffect(() => {
    pictureRemovalGeneration.current += 1;
    setPictureRemoval((current) => (current?.state === "running" ? current : null));
  }, [pictureSelectionKey]);
  const currentPictureRemoval = pictureRemoval?.key === pictureSelectionKey ? pictureRemoval : null;
  const removingPictures = pictureRemoval?.state === "running";
  const removePicturesDisabled =
    !pictures.selection || mediaMaintenance?.hydrate.state === "running" || removingPictures;
  async function removeSelectedPictures() {
    const selection = pictures.selection;
    if (!selection || removingPictures) return;
    const key = pictureSelectionKey;
    const generation = pictureRemovalGeneration.current;
    setRemovePicturesOpen(false);
    setPictureRemoval({ key, state: "running" });
    try {
      const result = await onRemoveMediaPictures(selection);
      if (generation !== pictureRemovalGeneration.current) {
        setPictureRemoval((current) => (current?.state === "running" ? null : current));
        return;
      }
      setPictureRemoval({ key, state: "succeeded", result });
      pictures.reload();
    } catch (error) {
      if (generation !== pictureRemovalGeneration.current) {
        setPictureRemoval((current) => (current?.state === "running" ? null : current));
        return;
      }
      const message =
        error instanceof Error && error.message.trim() && !/^Request failed \(\d+\)$/.test(error.message)
          ? error.message
          : "The pictures could not be removed.";
      setPictureRemoval({ key, state: "failed", message });
    }
  }
  const mediaDisabled =
    !browserOnline ||
    !writeToken ||
    !mediaMaintenance?.cache.configured ||
    !pictures.estimate ||
    storageObservationRunning;
  const mediaDisabledReason = !browserOnline
    ? "You're offline. Connect to the internet to save pictures."
    : !writeToken
      ? "This screen cannot make changes right now."
      : !mediaMaintenance?.cache.configured
        ? "This app has no picture folder set up."
        : !pictures.estimate
          ? pictures.reason
          : storageObservationRunning
            ? "Wait for the disk space check to finish."
            : null;

  const rulesRefreshDisabled =
    !browserOnline ||
    !writeToken ||
    !rulesMaintenance?.supported ||
    !onStartRulesRefresh ||
    writerBusy ||
    rulesRefreshPending;
  const rulesRefreshDisabledReason = rulesRefreshPending
    ? "Starting the rules-data refresh…"
    : !browserOnline
      ? "You're offline. Connect to the internet to refresh the rules data."
      : !writeToken
        ? "This screen cannot make changes right now."
        : rulesMaintenance && !rulesMaintenance.supported
          ? "Rules-data refresh is unavailable. Compatible local storage and a configured rules-data source are required."
          : !onStartRulesRefresh
            ? "This screen cannot start a rules-data refresh."
            : writerBusy
              ? "Wait until the running update, backup or check has finished."
              : null;
  const rulesPanelNotice =
    rulesMaintenance?.refresh.state === "failed" ? (
      <p className="safety-error">
        Refresh failed: {(rulesMaintenance.refresh.error ?? "Unknown error").replace(/[.!?]$/u, "")}. Saved facts remain
        active.
      </p>
    ) : statusFailures.rules === "unknown" ? (
      <p className="safety-error">Rules-data status could not be read. It is unknown.</p>
    ) : null;
  const updateReasonVisible =
    catalogMaintenance?.refresh.state !== "running" && updateDisabled ? updateDisabledReason : null;
  const checkReasonVisible = checkDisabled ? checkDisabledReason : null;
  const sharedCardReason =
    updateReasonVisible && checkReasonVisible && updateReasonVisible === checkReasonVisible
      ? updateReasonVisible
      : null;

  return (
    <>
      {operationMessage && (
        <p className="maintenance-message" role="status">
          {operationMessage}
        </p>
      )}

      <div data-maintenance-view="card-data" hidden={view !== "card-data"}>
        {showDetail("card-data") && (
          <>
            <div className="settings-panel" data-settings-panel="card-data">
              <SettingsRow
                id="card-updates"
                title={
                  <>
                    <span
                      className={`settings-dot${catalogStatus.freshness === "current" ? "" : " settings-dot--off"}`}
                      aria-hidden="true"
                    />
                    <span>{catalogTitle}</span>
                  </>
                }
                description={catalogDescription}
                notes={
                  <>
                    {statusFailures.catalog === "stale" && (
                      <p className="safety-error">{statusFailureNote("Card update", statusFailures.catalog)}</p>
                    )}
                    {catalogFailed && (
                      <p className="safety-error">
                        Update failed: {(catalogMaintenance?.refresh.error ?? "Unknown error").replace(/[.!?]$/u, "")}.
                        {catalogMaintenance?.active
                          ? " Your previous card list is still in use."
                          : " No new card list was installed."}
                      </p>
                    )}
                    {catalogMaintenance?.refresh.state === "cancelled" && (
                      <p>Update cancelled. Your previous card list is still in use.</p>
                    )}
                    {catalogMaintenance?.refresh.state === "succeeded" &&
                      (catalogMaintenance.refresh.snapshotId ||
                        (catalogMaintenance.refresh.origin !== "included" && !catalogMaintenance.refresh.deckData)) && (
                        <p>
                          {catalogMaintenance.refresh.reusedActiveSnapshot
                            ? "Already up to date; no new card list was needed."
                            : "New card list checked and installed."}
                        </p>
                      )}
                    {catalogMaintenance?.refresh.state === "succeeded" &&
                      !catalogMaintenance.refresh.snapshotId &&
                      catalogMaintenance.refresh.origin === "included" && (
                        <p>The card list that came with the app is ready.</p>
                      )}
                    {catalogMaintenance?.refresh.state === "succeeded" &&
                      !catalogMaintenance.refresh.snapshotId &&
                      catalogMaintenance.refresh.origin !== "included" &&
                      catalogMaintenance.refresh.deckData?.state === "done" && <p>Deck-builder extras checked.</p>}
                    {(deckDataFailed || keptDeckData.length > 0 || missingDeckData.length > 0) && (
                      <p className="safety-error">
                        Some deck-builder extras were not updated.
                        {keptDeckData.length > 0 ? ` Still using the earlier copy of: ${keptDeckData.join(", ")}.` : ""}
                        {missingDeckData.length > 0 ? ` Not available: ${missingDeckData.join(", ")}.` : ""}
                      </p>
                    )}
                    {refreshProgress && (
                      <div className="refresh-progress">
                        {/* The live region carries the phase name only, so a change is
                        announced once instead of with every counter update. */}
                        <small id="card-update-status" className="refresh-progress-phase" role="status">
                          {refreshProgress.phaseLabel}
                        </small>
                        {/* Determinate only when a real total exists; otherwise the bar is
                        indeterminate rather than showing an invented percentage. */}
                        {refreshProgress.determinate ? (
                          <progress
                            className="refresh-progress-bar"
                            aria-label={`Card update: ${refreshProgress.phaseLabel}`}
                            value={refreshProgress.determinate.value}
                            max={refreshProgress.determinate.maximum}
                          />
                        ) : (
                          <progress
                            className="refresh-progress-bar"
                            aria-label={`Card update: ${refreshProgress.phaseLabel}`}
                          />
                        )}
                        {refreshProgress.detail && (
                          <small className="refresh-progress-detail">{refreshProgress.detail}</small>
                        )}
                      </div>
                    )}
                    {deckDataRunning && (
                      <small role="status">
                        Card data is ready. Updating deck-builder extras: card roles, example decks and Forge lists…
                      </small>
                    )}
                    {(catalogCheckPending || catalogCheck) && (
                      <small
                        id="card-check-status"
                        className="catalog-check-result"
                        role="status"
                        data-catalog-check={catalogCheckPending ? "checking" : catalogCheck!.result}
                      >
                        {catalogCheckPending
                          ? "Checking for a newer card list…"
                          : `Checked ${formatDateTime(catalogCheck!.checkedAt)}. ${catalogCheck!.message}`}
                      </small>
                    )}
                    {sharedCardReason ? (
                      <p id="card-update-reason" className="why">
                        {sharedCardReason}
                      </p>
                    ) : (
                      <>
                        {updateReasonVisible && (
                          <p id="card-update-reason" className="why">
                            {updateReasonVisible}
                          </p>
                        )}
                        {checkReasonVisible && (
                          <p id="card-check-reason" className="why">
                            {checkReasonVisible}
                          </p>
                        )}
                      </>
                    )}
                  </>
                }
              >
                <div className="settings-row__actions">
                  <button
                    type="button"
                    className="safety-action safety-action--quiet"
                    aria-describedby={
                      catalogCheckPending
                        ? "card-check-status"
                        : catalogRunning && checkDisabled && !checkReasonVisible
                          ? "card-update-status"
                          : checkDisabled && checkReasonVisible
                            ? sharedCardReason
                              ? "card-update-reason"
                              : "card-check-reason"
                            : undefined
                    }
                    disabled={checkDisabled}
                    onClick={() => void onCheckCatalog()}
                  >
                    {catalogCheckPending ? "Checking…" : "Check for updates"}
                  </button>
                  {catalogMaintenance?.refresh.state === "running" ? (
                    <button
                      type="button"
                      className="safety-action safety-action--quiet"
                      onClick={() => void onCancelRefresh()}
                    >
                      Cancel update
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="safety-action"
                      aria-describedby={updateDisabled && updateReasonVisible ? "card-update-reason" : undefined}
                      disabled={updateDisabled}
                      onClick={() => void onStartRefresh()}
                    >
                      Update now
                    </button>
                  )}
                </div>
              </SettingsRow>
              {catalogCheckProblem && (
                <SettingsRow
                  id="card-database-check-problem"
                  title="Card database check"
                  notes={
                    <p className="safety-error">
                      {catalogCheckProblem === "failed"
                        ? "The card database check found a problem. See Details below."
                        : "The result of the card database check could not be read. See Details below."}
                    </p>
                  }
                />
              )}
              <CatalogAutoRefreshControl active={view === "card-data"} writeToken={writeToken} />
            </div>
            <details
              className="settings-details"
              open={catalogDetailsOpen}
              onToggle={(event) => setCatalogDetailsOpen(event.currentTarget.open)}
            >
              <summary>Details</summary>
              <dl>
                <dt>Where cards come from</dt>
                <dd>
                  {!statusLoaded
                    ? "Checking the card list…"
                    : statusFailures.catalog === "unknown"
                      ? "Card update status could not be read."
                      : catalogMaintenance?.active
                        ? `${formatProvider(catalogMaintenance.active.provider)} (${catalogMaintenance.active.feed}), list of ${
                            catalogMaintenance.active.providerUpdatedAt
                              ? formatDateTime(catalogMaintenance.active.providerUpdatedAt)
                              : "date unknown"
                          }`
                        : "No card list has been downloaded yet."}
                </dd>
                <dt>Next step</dt>
                <dd>{maintenanceNextAction(catalogStatus.freshness, "Update now")}</dd>
              </dl>
              <CatalogVerification
                writeToken={writeToken}
                active={view === "card-data"}
                onProblemChange={setCatalogCheckProblem}
              />
            </details>
          </>
        )}
      </div>

      <div data-maintenance-view="backups" hidden={view !== "backups"}>
        {showDetail("backups") && (
          <>
            <div className="settings-panel" data-settings-panel="backups">
              <SettingsRow
                id="backup"
                title={
                  <>
                    <span
                      className={`settings-dot${!backupFailed && (hasVerifiedBackup || backupRunning) ? "" : " settings-dot--off"}`}
                      aria-hidden="true"
                    />
                    <span>{backupTitle}</span>
                  </>
                }
                description={backupDescription}
                notes={
                  <>
                    {statusFailures.backup === "stale" && (
                      <p className="safety-error">{statusFailureNote("Backup", statusFailures.backup)}</p>
                    )}
                    {backupMaintenance?.backup.capacity && (
                      <BackupCapacitySummary capacity={backupMaintenance.backup.capacity} />
                    )}
                    {backupRunning && (
                      <div className="refresh-progress">
                        <small id="backup-progress-status" className="refresh-progress-phase" role="status">
                          {backupPhase.status}
                        </small>
                        <progress className="refresh-progress-bar" aria-label={backupPhase.ariaLabel} />
                        <small className="refresh-progress-detail">
                          {backupPhase.detail ? `${backupPhase.detail} ` : ""}
                          {backupRunningDetail(backupMaintenance?.backup.startedAt, Date.now())}
                        </small>
                      </div>
                    )}
                    {(backupFailed || backupRunning) && lastVerifiedAt && (
                      <p>Last good backup: {formatDateTime(lastVerifiedAt)}.</p>
                    )}
                    {backupDisabled && backupDisabledReason && (
                      <p id="backup-reason" className="why">
                        {backupDisabledReason}
                      </p>
                    )}
                  </>
                }
              >
                <button
                  type="button"
                  className={
                    hasVerifiedBackup || backupRunning || backupFailed
                      ? "safety-action safety-action--quiet"
                      : "primary-button"
                  }
                  aria-describedby={backupDescribedBy}
                  disabled={backupDisabled}
                  onClick={() => void onStartBackup()}
                >
                  {backupRunning ? "Creating backup…" : "Back up now"}
                </button>
              </SettingsRow>
              <AutomaticBackupControls
                active={view === "backups"}
                enrolled={enrollmentStatus?.enrolled === true}
                refreshKey={JSON.stringify([
                  managedEnrollment.status,
                  backupMaintenance?.backup.destinationDirectory,
                  backupMaintenance?.backup.state,
                ])}
                busy={writerBusy || managedEnrollmentPending}
                writeToken={writeToken}
                // Other unenrolled folders keep their own confirmation below; an automatic one already replaces backups.
                onEnroll={
                  enrollmentStatus?.automaticRetirement && !enrollmentStatus.enrolled
                    ? onEnrollManagedReplacement
                    : undefined
                }
                enrollError={managedEnrollment.error}
              />
              <SettingsRow
                id="backup-folder"
                title="Backup folder"
                description={shownBackupFolder ?? "unknown"}
                notes={
                  <>
                    {backupLocationWarning && (
                      <p role="status" className="safety-warning">
                        {backupLocationWarning}
                      </p>
                    )}
                    {folderDisabled && folderDisabledReason && (
                      <p id="backup-folder-reason" className="why">
                        {folderDisabledReason}
                      </p>
                    )}
                  </>
                }
              >
                {backupMaintenance?.destinationReviewSupported && (
                  <button
                    type="button"
                    className="safety-action safety-action--quiet"
                    aria-describedby={folderDisabled && folderDisabledReason ? "backup-folder-reason" : undefined}
                    disabled={folderDisabled}
                    onClick={() => setBackupDestinationOpen(true)}
                  >
                    Change folder…
                  </button>
                )}
              </SettingsRow>
              <BackupReplacementControls
                enrollment={managedEnrollment}
                managedEnrollmentPending={managedEnrollmentPending}
                busy={writerBusy}
                writeToken={writeToken}
                replacement={backupMaintenance?.backup.managedReplacement}
                onEnroll={onEnrollManagedReplacement}
                onUnenroll={onUnenrollManagedReplacement}
                onRefreshStatus={onRefreshEnrollmentStatus}
              />
            </div>
            <details className="settings-details">
              <summary>How to go back to a backup</summary>
              <p>
                The app can't do this from this screen yet. Close the app, then follow the restore guide. Your current
                data is never overwritten: the backup is put in a new folder.
              </p>
              <p>
                <code>pnpm --filter @mtg-tool/data backup:restore &lt;backup folder&gt; &lt;new folder&gt;</code>
              </p>
            </details>
            {/* Kept mounted with its parent so a cancelled review keeps its
                entered path while navigating Settings. */}
            <BackupDestinationDialog
              open={backupDestinationOpen && view === "backups"}
              writeToken={writeToken}
              busy={writerBusy}
              onStart={onStartBackup}
              onClose={() => setBackupDestinationOpen(false)}
            />
          </>
        )}
      </div>

      <div data-maintenance-view="collection-images" hidden={view !== "collection-images"}>
        {showDetail("collection-images") && (
          <div className="settings-panel" data-settings-panel="collection-images">
            {pictures.controls}
            {pictures.binder && (
              <SettingsRow
                id="picture-binder"
                title="Which binder?"
                description="The app saves every card in it, both sides."
              >
                {collectionPicker}
              </SettingsRow>
            )}
            <SettingsRow
              id="save-pictures"
              title="Save the pictures"
              description="Runs in the background. Pictures you already have are skipped."
              notes={
                <>
                  {pictures.estimate && (
                    <small role="status">
                      {pictures.estimate.missing.toLocaleString()}{" "}
                      {pictures.estimate.missing === 1 ? "picture" : "pictures"} to download
                      {pictures.estimate.estimatedBytes !== undefined &&
                        pictures.estimate.missing > 0 &&
                        ` (about ${formatFileSize(pictures.estimate.estimatedBytes)})`}
                      .
                    </small>
                  )}
                  {pictures.binder && collectionTarget && <small>Selected: {collectionTarget.displayName}</small>}
                  {mediaMaintenance?.hydrate.target && (
                    <small role="status">Saving pictures of: {mediaMaintenance.hydrate.target.displayName}</small>
                  )}
                  {mediaMaintenance?.hydrate.state === "running" && (
                    <div className="refresh-progress">
                      <small className="refresh-progress-phase" role="status">
                        Saving the pictures
                      </small>
                      <progress
                        className="refresh-progress-bar"
                        aria-label="Saving card pictures"
                        {...(mediaMaintenance.hydrate.progress
                          ? {
                              value: mediaMaintenance.hydrate.progress.completed,
                              max: Math.max(1, mediaMaintenance.hydrate.progress.total),
                            }
                          : {})}
                      />
                      <small className="refresh-progress-detail">
                        {mediaMaintenance.hydrate.progress
                          ? `${mediaMaintenance.hydrate.progress.completed} of ${mediaMaintenance.hydrate.progress.total} pictures done`
                          : "Starting…"}
                      </small>
                    </div>
                  )}
                  {mediaMaintenance?.hydrate.state === "succeeded" && mediaMaintenance.hydrate.summary && (
                    <small role="status">
                      {mediaMaintenance.hydrate.summary.stored} pictures saved (
                      {formatFileSize(mediaMaintenance.hydrate.summary.bytesStored)}).{" "}
                      {mediaMaintenance.hydrate.summary.alreadyCached} were already here.{" "}
                      {mediaMaintenance.hydrate.summary.missing} have no picture.{" "}
                      {formatFileSize(mediaMaintenance.hydrate.summary.cohortBytes)} in total.
                    </small>
                  )}
                  {mediaMaintenance?.hydrate.state === "succeeded" &&
                    (mediaMaintenance.hydrate.summary?.failed ?? 0) > 0 && (
                      <small className="safety-error">
                        {mediaMaintenance.hydrate.summary?.failed} pictures could not be downloaded. Press Save pictures
                        to try them again.
                      </small>
                    )}
                  {mediaMaintenance?.hydrate.state === "cancelled" && (
                    <small>Stopped. Pictures already saved stay on this PC.</small>
                  )}
                  {mediaMaintenance?.hydrate.state === "failed" && (
                    <small className="safety-error">Saving pictures failed: {mediaMaintenance.hydrate.error}</small>
                  )}
                  {(statusFailures.media === "unknown" || statusFailures.media === "stale") && (
                    <small className="safety-error">{statusFailureNote("Card picture", statusFailures.media)}</small>
                  )}
                  {mediaDisabled && mediaMaintenance?.hydrate.state !== "running" && mediaDisabledReason && (
                    <p id="save-pictures-reason" className="why">
                      {mediaDisabledReason}
                    </p>
                  )}
                </>
              }
            >
              {mediaMaintenance?.hydrate.state === "running" ? (
                <button
                  type="button"
                  className="safety-action safety-action--quiet"
                  onClick={() => void onCancelMediaHydration()}
                >
                  Stop saving
                </button>
              ) : (
                <button
                  type="button"
                  className="safety-action"
                  aria-describedby={mediaDisabled && mediaDisabledReason ? "save-pictures-reason" : undefined}
                  disabled={mediaDisabled}
                  onClick={() => pictures.selection && void onStartMediaHydration(pictures.selection)}
                >
                  Save pictures
                </button>
              )}
            </SettingsRow>
            <SettingsRow
              id="remove-pictures"
              title="Remove the pictures"
              description="Frees space on this PC. Pictures your other decks and binders use stay."
              notes={
                <>
                  {currentPictureRemoval?.state === "succeeded" && (
                    <small role="status">{pictureRemovalMessage(currentPictureRemoval.result)}</small>
                  )}
                  {currentPictureRemoval?.state === "failed" && (
                    <small className="safety-error">{currentPictureRemoval.message}</small>
                  )}
                </>
              }
            >
              <button
                type="button"
                className="safety-action safety-action--quiet"
                disabled={removePicturesDisabled}
                onClick={() => setRemovePicturesOpen(true)}
              >
                {removingPictures ? "Removing…" : "Remove pictures"}
              </button>
            </SettingsRow>
            <SettingsRow
              id="offline-needs"
              title="What still needs the internet"
              description="Updating cards and prices, pictures and set symbols you haven't saved, and checking a deck for combos. Everything else works offline."
            />
          </div>
        )}
        {removePicturesOpen && showDetail("collection-images") && (
          <SheetDialog title="Remove these pictures?" onClose={() => setRemovePicturesOpen(false)}>
            <p className="sheet-body">You can download them again later.</p>
            <SheetActions>
              <button type="button" className="sheet-text-button" onClick={() => setRemovePicturesOpen(false)}>
                Cancel
              </button>
              <button type="button" className="sheet-danger" onClick={() => void removeSelectedPictures()}>
                Remove pictures
              </button>
            </SheetActions>
          </SheetDialog>
        )}
      </div>

      <div data-maintenance-view="storage" hidden={view !== "storage"}>
        {showDetail("storage") && (
          <ManagedStorageControls
            managedStorage={managedStorage}
            managedStorageStartPending={managedStorageStartPending}
            managedStorageCancelPending={managedStorageCancelPending}
            writerBusy={writerBusy}
            writeToken={writeToken}
            onMeasure={onStartStorageObservation}
            onCancel={onCancelStorageObservation}
            onRefreshStatus={onRefreshStorageStatus}
          />
        )}
      </div>
      <div data-maintenance-view="rules" hidden={view !== "rules"}>
        {showDetail("rules") && (
          <CommanderProfileControls
            browserOnline={browserOnline}
            writeToken={writeToken}
            writerBusy={writerBusy}
            factsSnapshotId={rulesMaintenance?.active?.snapshotId ?? null}
            onProfileSettled={onCommanderProfileSettled}
            cardDataDate={
              catalogMaintenance?.active?.providerUpdatedAt ?? rulesMaintenance?.active?.providerUpdatedAt ?? null
            }
            panelNotice={rulesPanelNotice}
          >
            <div data-settings-row="rules-data">
              <SettingsRow
                id="rules-data"
                title="Commander rules data"
                description="Updates the card facts the deck check uses. A changed banned or Game Changers list installs a new dated Commander rules set from the same Scryfall card data."
                notes={
                  <>
                    <p>
                      {rulesMaintenance?.active
                        ? `Last successful facts: ${formatDateTime(rulesMaintenance.active.providerUpdatedAt)}`
                        : !statusLoaded
                          ? "Checking the rules-data status…"
                          : statusFailures.rules === "unknown"
                            ? "Rules-data status could not be read. It is unknown."
                            : "No separate saved copy of the rules data is installed."}
                    </p>
                    {statusFailures.rules === "stale" && (
                      <small className="safety-error">{statusFailureNote("Rules data", statusFailures.rules)}</small>
                    )}
                    {rulesMaintenance && !rulesMaintenance.supported && (
                      <small>
                        Rules-data refresh is unavailable. Compatible local storage and a configured rules-data source
                        are required.
                      </small>
                    )}
                    {rulesMaintenance?.refresh.state === "failed" && (
                      <small className="safety-error">
                        Refresh failed: {(rulesMaintenance.refresh.error ?? "Unknown error").replace(/[.!?]$/u, "")}.
                        Saved facts remain active.
                      </small>
                    )}
                    {rulesMaintenance?.refresh.state === "cancelled" && (
                      <small>Refresh cancelled. Saved facts remain active.</small>
                    )}
                    {rulesMaintenance?.refresh.state === "succeeded" && (
                      <small>
                        {rulesMaintenance.refresh.reusedActiveSnapshot
                          ? "Rules data is already current."
                          : "New rules data verified and activated."}
                      </small>
                    )}
                    {rulesProgress && (
                      <div className="refresh-progress">
                        <small className="refresh-progress-phase" role="status">
                          {rulesProgress.phaseLabel.replaceAll("catalog", "rules data")}
                        </small>
                        <progress
                          className="refresh-progress-bar"
                          aria-label="Rules-data refresh"
                          {...(rulesProgress.determinate
                            ? { value: rulesProgress.determinate.value, max: rulesProgress.determinate.maximum }
                            : {})}
                        />
                        {rulesProgress.detail && (
                          <small className="refresh-progress-detail">{rulesProgress.detail}</small>
                        )}
                      </div>
                    )}
                    {rulesMaintenance?.refresh.state !== "running" &&
                      rulesRefreshDisabled &&
                      rulesRefreshDisabledReason && (
                        <p id="rules-data-reason" className="why">
                          {rulesRefreshDisabledReason}
                        </p>
                      )}
                  </>
                }
              >
                {rulesMaintenance?.refresh.state === "running" ? (
                  <button
                    type="button"
                    className="safety-action safety-action--quiet"
                    onClick={() => void onCancelRulesRefresh?.()}
                  >
                    Cancel rules-data refresh
                  </button>
                ) : (
                  <button
                    type="button"
                    className="safety-action"
                    aria-describedby={
                      rulesRefreshDisabled && rulesRefreshDisabledReason ? "rules-data-reason" : undefined
                    }
                    disabled={rulesRefreshDisabled}
                    onClick={() => void startRulesRefreshOnce()}
                  >
                    {rulesRefreshPending ? "Starting…" : "Refresh rules data"}
                  </button>
                )}
              </SettingsRow>
            </div>
          </CommanderProfileControls>
        )}
        {showDetail("rules") && (
          <div className="settings-panel" data-settings-panel="rule-book">
            <div data-settings-row="rule-book">
              <SettingsRow id="rule-book" title="Rule book" description="Read Wizards' Comprehensive Rules offline.">
                <button
                  type="button"
                  className="safety-action"
                  onClick={() => {
                    window.location.hash = ruleBookHash();
                  }}
                >
                  Open
                </button>
              </SettingsRow>
            </div>
          </div>
        )}
      </div>
    </>
  );
}
