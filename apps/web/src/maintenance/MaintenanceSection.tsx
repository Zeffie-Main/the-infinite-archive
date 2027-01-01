import type { SettingsSection } from "../navigation.js";
import { MaintenancePanel } from "./MaintenancePanel.js";
import type { MaintenanceController } from "./useMaintenance.js";

export function MaintenanceSection({
  controller,
  browserOnline,
  writeToken,
  collectionReloadSignal = 0,
  renamedBinder = null,
  view,
}: {
  controller: MaintenanceController;
  browserOnline: boolean;
  /** The write token stays owned by the app shell and is passed down read-only. */
  writeToken: string;
  collectionReloadSignal?: number;
  renamedBinder?: { collectionId: string; displayName: string } | null;
  view: SettingsSection | null;
}) {
  return (
    <section className="data-safety maintenance-surface" aria-label="Data maintenance and recovery">
      {!browserOnline && (
        <div className="offline-banner" role="status">
          <strong>You’re offline.</strong>
          <span>
            Your saved card list and collection still work. New card updates, pictures, and current prices may be
            unavailable.
          </span>
        </div>
      )}
      <MaintenancePanel
        operationMessage={controller.operationMessage}
        catalogMaintenance={controller.catalogMaintenance}
        rulesMaintenance={controller.rulesMaintenance}
        onStartRulesRefresh={controller.startRulesRefresh}
        onCancelRulesRefresh={controller.cancelRulesRefresh}
        onCommanderProfileSettled={controller.recheckCommanderProfileHead}
        backupMaintenance={controller.backupMaintenance}
        mediaMaintenance={controller.mediaMaintenance}
        statusFailures={controller.statusFailures}
        statusLoaded={controller.statusLoaded}
        managedStorage={controller.managedStorage}
        managedStorageStartPending={controller.managedStorageStartPending}
        managedStorageCancelPending={controller.managedStorageCancelPending}
        managedEnrollment={controller.managedEnrollment}
        managedEnrollmentPending={controller.managedEnrollmentPending}
        onStartStorageObservation={controller.startStorageObservation}
        onCancelStorageObservation={controller.cancelStorageObservation}
        onRefreshStorageStatus={controller.refreshManagedStorageStatus}
        onEnrollManagedReplacement={controller.enrollManagedReplacement}
        onUnenrollManagedReplacement={controller.unenrollManagedReplacement}
        onRefreshEnrollmentStatus={controller.refreshManagedEnrollmentStatus}
        writeToken={writeToken}
        browserOnline={browserOnline}
        collectionActiveSnapshotId={controller.collectionActiveSnapshotId}
        collectionReloadSignal={collectionReloadSignal}
        renamedBinder={renamedBinder}
        onStartRefresh={controller.startRefresh}
        onCancelRefresh={controller.cancelRefresh}
        catalogCheckPending={controller.catalogCheckPending}
        onCheckCatalog={controller.checkCatalog}
        onStartBackup={controller.startBackup}
        onStartMediaHydration={controller.startMediaHydration}
        onCancelMediaHydration={controller.cancelMediaHydration}
        onRemoveMediaPictures={controller.removeMediaPictures}
        view={view}
      />
    </section>
  );
}
