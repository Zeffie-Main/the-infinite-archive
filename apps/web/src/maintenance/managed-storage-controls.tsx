import type { AppStorageDiskUse, ManagedBackupStorageCategory, ManagedBackupStorageResult } from "@mtg-tool/shared";
import type { ReactNode } from "react";
import { formatDateTime, formatFileSize } from "../shared/formatting.js";
import { isManagedStorageRunning, type ManagedStorageMaintenance } from "./useMaintenance.js";
import "./managed-storage-controls.css";
import { SettingsRow } from "./settings-row.js";

const storageCategories: Array<{
  key: keyof ManagedBackupStorageResult["categories"];
  label: string;
}> = [
  { key: "currentRecovery", label: "Current backup" },
  { key: "pendingRetirement", label: "Old backups waiting to be removed" },
  { key: "interruptedCandidates", label: "Unfinished backups" },
  { key: "managedMetadata", label: "Backup records" },
];

function CategoryMeasurements({ categories }: { categories: ManagedBackupStorageResult["categories"] }) {
  return (
    <dl className="managed-storage__categories" aria-label="Backup figures">
      {storageCategories.map(({ key, label }) => {
        const category: ManagedBackupStorageCategory = categories[key];
        return (
          <div className="managed-storage__category" key={key}>
            <dt className="managed-storage__category-label">{label}</dt>
            <dd className="managed-storage__category-size">{formatFileSize(category.bytes)}</dd>
            <dd className="managed-storage__category-detail">
              {category.files} files · {category.directories} folders · {category.containers} sets
            </dd>
          </div>
        );
      })}
    </dl>
  );
}

const appStorageKinds: Array<{ key: keyof AppStorageDiskUse["kinds"]; label: string }> = [
  { key: "userStore", label: "Binders, decks and wishlists" },
  { key: "catalog", label: "Card list and prices" },
  { key: "media", label: "Card pictures" },
  { key: "rules", label: "Rules files" },
  { key: "backups", label: "Backups" },
  { key: "other", label: "Other app files" },
];

function AppDiskUse({ diskUse }: { diskUse: AppStorageDiskUse }) {
  return (
    <div className="managed-storage__app-use">
      <dl className="managed-storage__categories" aria-label="Disk space by kind">
        {appStorageKinds.map(({ key, label }) => {
          const bytes = diskUse.kinds[key];
          return (
            <div className="managed-storage__category" key={key}>
              <dt className="managed-storage__category-label">{label}</dt>
              <dd className="managed-storage__category-size">{bytes === null ? "Unknown" : formatFileSize(bytes)}</dd>
            </div>
          );
        })}
      </dl>
      <small>
        Drive free space: {diskUse.driveFreeBytes === null ? "Unknown" : formatFileSize(diskUse.driveFreeBytes)}
      </small>
    </div>
  );
}

function sumOrNull(values: Array<number | null>): number | null {
  return values.every((value): value is number => value !== null)
    ? values.reduce((total, value) => total + value, 0)
    : null;
}

function DiskUseBar({ diskUse }: { diskUse: AppStorageDiskUse }) {
  const kinds = diskUse.kinds;
  const groups = [
    {
      key: "catalog",
      label: "Card list and prices",
      color: "var(--accent)",
      bytes: kinds.catalog,
    },
    {
      key: "media",
      label: "Card pictures",
      color: "var(--accent-muted)",
      bytes: kinds.media,
    },
    {
      key: "backups",
      label: "Backups",
      color: "#8c8c8c",
      bytes: kinds.backups,
    },
    {
      key: "files",
      label: "Your binders, decks and other files",
      color: "#5c5c5c",
      bytes: sumOrNull([kinds.userStore, kinds.rules, kinds.other]),
    },
  ];
  const known = groups.filter((group): group is (typeof groups)[number] & { bytes: number } => group.bytes !== null);
  const total = known.reduce((sum, group) => sum + group.bytes, 0);
  return (
    <>
      {total > 0 && (
        <div className="settings-disk-bar" aria-hidden="true">
          {known
            .filter((group) => group.bytes > 0)
            .map((group) => (
              <i key={group.key} style={{ width: `${(group.bytes / total) * 100}%`, background: group.color }} />
            ))}
        </div>
      )}
      <ul className="settings-disk-legend" aria-label="Disk space by group">
        {groups.map((group) => (
          <li key={group.key}>
            <span className="settings-disk-swatch" style={{ background: group.color }} aria-hidden="true" />
            <span>{group.label}</span>
            <span>{group.bytes === null ? "not measured" : formatFileSize(group.bytes)}</span>
          </li>
        ))}
      </ul>
    </>
  );
}

function MeasuredDetails({ result }: { result: ManagedBackupStorageResult }) {
  return (
    <>
      <p className="managed-storage__scope">These figures cover the app's own folders, not other files on the drive.</p>
      {result.diskUse && <AppDiskUse diskUse={result.diskUse} />}
      {!result.enrolled ? (
        <div className="managed-storage__state" role="status">
          <p>
            The app does not replace old backups in a folder, so there are no backup figures. Measured{" "}
            {formatDateTime(result.observedAt)}.
          </p>
        </div>
      ) : (
        <>
          <CategoryMeasurements categories={result.categories} />
          <small>Measured: {formatDateTime(result.observedAt)}</small>
          <small>
            Last checked backup: {result.currentVerifiedAt ? formatDateTime(result.currentVerifiedAt) : "none recorded"}
          </small>
          <small className="managed-storage__hint">
            This is the saved date of that check. Measuring does not check the backup again.
          </small>
          {result.retirementPending && <small>An old backup is waiting to be removed.</small>}
          {result.interrupted && <small>Unfinished backups were found.</small>}
        </>
      )}
    </>
  );
}

/**
 * Read-only managed storage settings. Every measurement is an explicit guarded request; status reads never
 * start work, and nothing here claims cleanup, protection or fresh verification.
 */
export function ManagedStorageControls({
  managedStorage,
  managedStorageStartPending,
  managedStorageCancelPending,
  writerBusy,
  writeToken,
  onMeasure,
  onCancel,
  onRefreshStatus,
}: {
  managedStorage: ManagedStorageMaintenance;
  managedStorageStartPending: boolean;
  managedStorageCancelPending: boolean;
  writerBusy: boolean;
  writeToken: string;
  onMeasure: () => Promise<void>;
  onCancel: () => Promise<void>;
  onRefreshStatus: () => Promise<void>;
}) {
  const { status, availability, unavailableReason, error } = managedStorage;
  const running = isManagedStorageRunning(managedStorage);
  const measureDisabled = !writeToken || writerBusy || managedStorageStartPending;
  const measureDisabledReason = !writeToken
    ? "This screen cannot make changes right now."
    : writerBusy
      ? "Wait until the running update, backup or check has finished."
      : managedStorageStartPending
        ? "Starting the measurement…"
        : null;
  const observation = status?.supported === true ? status.observation : null;
  const result = observation?.state === "succeeded" ? observation.result : null;
  const diskUse = result?.diskUse ?? null;

  let title = "";
  let description: string | null = null;
  let notes: ReactNode = null;
  let controls: ReactNode = null;
  let showDiskUse = false;

  if (availability === "loading") {
    title = "Checking…";
  } else if (availability === "error") {
    title = "Disk space could not be read.";
    description = error ?? "Storage status could not be read.";
    controls = (
      <button type="button" className="safety-action safety-action--quiet" onClick={() => void onRefreshStatus()}>
        Try again
      </button>
    );
  } else if (availability === "unavailable") {
    title = "Disk space can't be measured here.";
    description = unavailableReason ?? "Disk space information is not available.";
  } else if (status?.supported === false) {
    title = "Disk space can't be measured here.";
    description = status.reason;
  } else if (observation) {
    if (error) {
      notes = (
        <p className="safety-error" role="status">
          {error}
        </p>
      );
    }
    if (observation.state === "running") {
      const stopping = observation.cancelRequested || managedStorageCancelPending;
      title = stopping ? "Stopping…" : "Measuring…";
      controls = (
        <>
          {stopping && (
            <p id="storage-cancel-reason" className="why">
              Waiting for the check to stop before showing a result.
            </p>
          )}
          <button
            type="button"
            className="safety-action safety-action--quiet"
            aria-describedby={stopping ? "storage-cancel-reason" : undefined}
            disabled={stopping}
            onClick={() => void onCancel()}
          >
            {stopping ? "Stopping…" : "Stop"}
          </button>
        </>
      );
    } else if (observation.state === "succeeded" && managedStorageStartPending) {
      title = "Measuring…";
      controls = (
        <>
          {measureDisabled && measureDisabledReason && (
            <p id="storage-measure-reason" className="why">
              {measureDisabledReason}
            </p>
          )}
          <button
            type="button"
            className="safety-action safety-action--quiet"
            aria-describedby={measureDisabled && measureDisabledReason ? "storage-measure-reason" : undefined}
            disabled
          >
            Starting…
          </button>
        </>
      );
    } else if (observation.state === "succeeded" && result) {
      showDiskUse = true;
      const allKindsKnown = diskUse ? appStorageKinds.every(({ key }) => diskUse.kinds[key] !== null) : false;
      const total =
        diskUse && allKindsKnown ? appStorageKinds.reduce((sum, { key }) => sum + (diskUse.kinds[key] ?? 0), 0) : null;
      if (diskUse) {
        title = total !== null ? `${formatFileSize(total)} used` : "Some folder sizes are not measured";
        const free = diskUse.driveFreeBytes;
        description =
          free === null
            ? `Free space on this drive is unknown. Measured ${formatDateTime(result.observedAt)}.`
            : `${formatFileSize(free)} free on this drive. Measured ${formatDateTime(result.observedAt)}.`;
      } else {
        title = "Storage measured";
        description = `Measured ${formatDateTime(result.observedAt)}.`;
      }
      controls = (
        <>
          {measureDisabled && measureDisabledReason && (
            <p id="storage-measure-reason" className="why">
              {measureDisabledReason}
            </p>
          )}
          <button
            type="button"
            className="safety-action safety-action--quiet"
            aria-describedby={measureDisabled && measureDisabledReason ? "storage-measure-reason" : undefined}
            disabled={measureDisabled}
            onClick={() => void onMeasure()}
          >
            Measure again
          </button>
        </>
      );
    } else if (observation.state === "failed") {
      title = "Measuring failed";
      notes = (
        <>
          {notes}
          <p className="safety-error">{observation.error}</p>
        </>
      );
      controls = (
        <>
          {measureDisabled && measureDisabledReason && (
            <p id="storage-measure-reason" className="why">
              {measureDisabledReason}
            </p>
          )}
          <button
            type="button"
            className="safety-action safety-action--quiet"
            aria-describedby={measureDisabled && measureDisabledReason ? "storage-measure-reason" : undefined}
            disabled={measureDisabled}
            onClick={() => void onMeasure()}
          >
            {managedStorageStartPending ? "Starting…" : "Try again"}
          </button>
        </>
      );
    } else if (observation.state === "cancelled") {
      title = "Stopped. Nothing new was measured.";
      controls = (
        <>
          {measureDisabled && measureDisabledReason && (
            <p id="storage-measure-reason" className="why">
              {measureDisabledReason}
            </p>
          )}
          <button
            type="button"
            className="safety-action safety-action--quiet"
            aria-describedby={measureDisabled && measureDisabledReason ? "storage-measure-reason" : undefined}
            disabled={measureDisabled}
            onClick={() => void onMeasure()}
          >
            {managedStorageStartPending ? "Starting…" : "Measure"}
          </button>
        </>
      );
    } else if (observation.state === "idle" && !running) {
      title = "Not measured yet";
      description = "Press Measure to see how much room the app takes.";
      controls = (
        <>
          {measureDisabled && measureDisabledReason && (
            <p id="storage-measure-reason" className="why">
              {measureDisabledReason}
            </p>
          )}
          <button
            type="button"
            className="safety-action"
            aria-describedby={measureDisabled && measureDisabledReason ? "storage-measure-reason" : undefined}
            disabled={measureDisabled}
            onClick={() => void onMeasure()}
          >
            {managedStorageStartPending ? "Starting…" : "Measure"}
          </button>
        </>
      );
    }
  }

  return (
    <>
      <div className="settings-panel managed-storage" data-settings-panel="storage">
        <SettingsRow id="storage-status" title={title} description={description} notes={notes}>
          {controls}
        </SettingsRow>
        {showDiskUse && diskUse && <DiskUseBar diskUse={diskUse} />}
      </div>
      {result && (
        <details className="settings-details">
          <summary>Details</summary>
          <MeasuredDetails result={result} />
        </details>
      )}
    </>
  );
}
