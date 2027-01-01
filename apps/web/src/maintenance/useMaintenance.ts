import {
  type PictureSelection,
  backupStatusResponseSchema,
  pictureRemovalSchema,
  type CommanderFactsStatusResponse,
  catalogStatusResponseSchema,
  collectionHeadStatusSchema,
  commanderFactsStatusResponseSchema,
  commanderProfileSetupStatusSchema,
  type DeckValidationSnapshotResponse,
  deckValidationSnapshotResponseSchema,
  type ManagedBackupStorageStatus,
  managedBackupEnrollmentStatusSchema,
  managedBackupStorageStatusSchema,
} from "@mtg-tool/shared";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  ApiError,
  parseWire,
  readApiJson,
  requestWriteToken,
  SERVICE_DOWN_MESSAGE,
  writeApiJson,
} from "../api/client.js";
import type { SettingsSection } from "../navigation.js";
import type { BackupMaintenance, CatalogMaintenance, MediaMaintenance } from "../shared/types.js";
import {
  type ManagedEnrollmentMaintenance,
  managedEnrollmentConfirmation,
  managedEnrollmentEndpoints,
} from "./backup-replacement-view.js";
import {
  createRefreshCompletionTracker,
  type DeckValidationUpdate,
  deckValidationChangeNotice,
  maintenanceUpdateLabel,
} from "./refresh-completion.js";

type ManagedStorageAvailability = "loading" | "available" | "unavailable" | "error";

/**
 * App-wide managed-storage state. `status` is the strict shared envelope. The
 * remaining fields describe only this browser's read/request outcome, so a
 * missing or failing optional storage endpoint never masquerades as a job state.
 */
export type ManagedStorageMaintenance = {
  status: ManagedBackupStorageStatus | null;
  availability: ManagedStorageAvailability;
  /** Honest compatibility reason for a 404/501 status endpoint. */
  unavailableReason: string | null;
  /** A local status-read or measure/cancel request problem for its own controls. */
  error: string | null;
};

const initialManagedStorage: ManagedStorageMaintenance = {
  status: null,
  availability: "loading",
  unavailableReason: null,
  error: null,
};

export type { ManagedEnrollmentMaintenance } from "./backup-replacement-view.js";

export type PictureRemoval = ReturnType<typeof pictureRemovalSchema.parse>;

const initialManagedEnrollment: ManagedEnrollmentMaintenance = {
  status: null,
  availability: "loading",
  error: null,
};

export function isManagedStorageRunning(storage: ManagedStorageMaintenance | null | undefined): boolean {
  if (!storage || storage.availability !== "available" || !storage.status || !storage.status.supported) return false;
  return storage.status.observation.state === "running";
}

export type MaintenanceStatuses = {
  rulesMaintenance?: CommanderFactsStatusResponse | null;
  catalogMaintenance: CatalogMaintenance | null;
  backupMaintenance: BackupMaintenance | null;
  mediaMaintenance: MediaMaintenance | null;
  managedStorage?: ManagedStorageMaintenance | null;
};

export type MaintenanceStatusFailure = "unknown" | "stale";

export type MaintenanceStatusFailures = {
  catalog: MaintenanceStatusFailure | null;
  backup: MaintenanceStatusFailure | null;
  media: MaintenanceStatusFailure | null;
  rules: MaintenanceStatusFailure | null;
};

export const NO_MAINTENANCE_STATUS_FAILURES: MaintenanceStatusFailures = {
  catalog: null,
  backup: null,
  media: null,
  rules: null,
};

// True while any of the four operations is still running. This is the single
// predicate behind the status poller, so the app polls exactly while a job is
// active and never in a terminal state. Storage observation joins the same
// poller rather than owning a second, per-tool interval.
export function isMaintenanceRunning({
  catalogMaintenance,
  backupMaintenance,
  mediaMaintenance,
  rulesMaintenance,
  managedStorage,
}: MaintenanceStatuses): boolean {
  return (
    rulesMaintenance?.refresh.state === "running" ||
    catalogMaintenance?.refresh.state === "running" ||
    backupMaintenance?.backup.state === "running" ||
    mediaMaintenance?.hydrate.state === "running" ||
    isManagedStorageRunning(managedStorage)
  );
}

function managedStorageUnavailableReason(error: unknown): string | null {
  if (!(error instanceof ApiError)) return null;
  if (error.status === 404) return "Managed storage observation is not available in this app version.";
  if (error.status === 501) return error.message;
  return null;
}

type MaintenanceNotice = {
  kind: "info" | "error";
  message: string;
  section?: SettingsSection;
};

export type MaintenanceController = {
  rulesMaintenance?: CommanderFactsStatusResponse | null;
  startRulesRefresh?: () => Promise<void>;
  cancelRulesRefresh?: () => Promise<void>;
  recheckCommanderProfileHead: () => Promise<void>;
  catalogMaintenance: CatalogMaintenance | null;
  backupMaintenance: BackupMaintenance | null;
  mediaMaintenance: MediaMaintenance | null;
  statusFailures: MaintenanceStatusFailures;
  /** True once the first status read has settled, successfully or not. */
  statusLoaded: boolean;
  managedStorage: ManagedStorageMaintenance;
  managedStorageStartPending: boolean;
  managedStorageCancelPending: boolean;
  managedEnrollment: ManagedEnrollmentMaintenance;
  managedEnrollmentPending: boolean;
  operationMessage: string;
  /** The same notice as operationMessage, with its semantic kind made explicit. */
  operationNotice: MaintenanceNotice | null;
  collectionActiveSnapshotId: string | null;
  startRefresh: () => Promise<void>;
  cancelRefresh: () => Promise<void>;
  /** True while the one metadata-only update check is in flight. */
  catalogCheckPending: boolean;
  checkCatalog: () => Promise<void>;
  startBackup: (destinationReviewId?: string, persistDestination?: boolean) => Promise<boolean>;
  startMediaHydration: (selection: PictureSelection) => Promise<void>;
  cancelMediaHydration: () => Promise<void>;
  removeMediaPictures: (selection: PictureSelection) => Promise<PictureRemoval>;
  startStorageObservation: () => Promise<void>;
  cancelStorageObservation: () => Promise<void>;
  refreshManagedStorageStatus: () => Promise<void>;
  /** Guarded replacement enrollment; resolves false when the server refused. */
  enrollManagedReplacement: () => Promise<boolean>;
  unenrollManagedReplacement: () => Promise<boolean>;
  refreshManagedEnrollmentStatus: () => Promise<void>;
  /** Re-read the active collection head after the collected inventory changes. */
  notifyCollectionChanged: () => Promise<void>;
};

type MaintenanceStatusReads = {
  catalog: PromiseSettledResult<CatalogMaintenance>;
  backup: PromiseSettledResult<BackupMaintenance>;
  media: PromiseSettledResult<MediaMaintenance>;
  rules: PromiseSettledResult<CommanderFactsStatusResponse>;
};

// A failed read is unknown when there is no retained value for that section, and
// stale when the previous value is still shown. Never collapse the two.
export function maintenanceStatusFailures(
  reads: MaintenanceStatusReads,
  retained: {
    catalog: CatalogMaintenance | null;
    backup: BackupMaintenance | null;
    media: MediaMaintenance | null;
    rules: CommanderFactsStatusResponse | null;
  },
): MaintenanceStatusFailures {
  return {
    catalog: reads.catalog.status === "fulfilled" ? null : retained.catalog ? "stale" : "unknown",
    backup: reads.backup.status === "fulfilled" ? null : retained.backup ? "stale" : "unknown",
    media: reads.media.status === "fulfilled" ? null : retained.media ? "stale" : "unknown",
    rules: reads.rules.status === "fulfilled" ? null : retained.rules ? "stale" : "unknown",
  };
}

function maintenanceStatusFailureNotice(failures: MaintenanceStatusFailures): MaintenanceNotice | null {
  const unknown: string[] = [];
  const stale: string[] = [];
  if (failures.catalog === "unknown") unknown.push("card data");
  if (failures.catalog === "stale") stale.push("card data");
  if (failures.backup === "unknown") unknown.push("backups");
  if (failures.backup === "stale") stale.push("backups");
  if (failures.media === "unknown") unknown.push("collection images");
  if (failures.media === "stale") stale.push("collection images");
  if (failures.rules === "unknown") unknown.push("rules data");
  if (failures.rules === "stale") stale.push("rules data");
  if (unknown.length === 0 && stale.length === 0) return null;
  const parts: string[] = [];
  if (unknown.length > 0) parts.push(`Could not read ${unknown.join(", ")} status. It is unknown.`);
  if (stale.length > 0) parts.push(`Could not refresh ${stale.join(", ")} status. Showing the last value read.`);
  const section: SettingsSection | undefined = failures.catalog
    ? "card-data"
    : failures.backup
      ? "backups"
      : failures.media
        ? "collection-images"
        : failures.rules
          ? "rules"
          : undefined;
  return { kind: "error", message: parts.join(" "), ...(section ? { section } : {}) };
}

export function visibleMaintenanceNotice(
  operationNotice: MaintenanceNotice | null,
  failures: MaintenanceStatusFailures,
  running: boolean,
): MaintenanceNotice | null {
  const failureNotice = maintenanceStatusFailureNotice(failures);
  return running && operationNotice ? operationNotice : (failureNotice ?? operationNotice);
}

// One failing status endpoint must not reject or replace the statuses that did
// load, so each read settles on its own.
export async function readMaintenanceStatuses(): Promise<MaintenanceStatusReads> {
  const [catalog, backup, media, rules] = await Promise.allSettled([
    readApiJson("/api/catalog/status").then((body) => parseWire(catalogStatusResponseSchema, body)),
    readApiJson("/api/system/backup/status").then((body) => parseWire(backupStatusResponseSchema, body)),
    readApiJson<MediaMaintenance>("/api/media/status"),
    readApiJson("/api/rules-data/status").then((body) => parseWire(commanderFactsStatusResponseSchema, body)),
  ]);
  return { catalog, backup, media, rules };
}

// One app-level maintenance controller for the whole app shell.
//
// It owns the status reads, the running-state poller, the operation messages, and
// the guarded start/cancel writes. Because it is mounted once in the shell rather
// than once per tab, a tab switch cannot duplicate a job, a poller, a message, or a
// mutation request — and the same state is visible on Cards, Collection, Decks, and
// dedicated deck routes without visiting every tab.
export function useMaintenance({
  serviceAvailable,
  writeToken,
  onCatalogRefreshSucceeded,
  onRulesRefreshSucceeded,
}: {
  serviceAvailable: boolean;
  writeToken: string;
  /**
   * Called once when a catalog refresh transitions running -> succeeded. The shell
   * uses it to reload the visible collection so sourced prices do not go stale
   * (D068) without remounting or refetching every tab.
   */
  onCatalogRefreshSucceeded: () => void;
  onRulesRefreshSucceeded?: () => void;
}): MaintenanceController {
  const [catalogMaintenance, setCatalogMaintenance] = useState<CatalogMaintenance | null>(null);
  const [catalogCheckPending, setCatalogCheckPending] = useState(false);
  const [rulesMaintenance, setRulesMaintenance] = useState<CommanderFactsStatusResponse | null>(null);
  const [backupMaintenance, setBackupMaintenance] = useState<BackupMaintenance | null>(null);
  const [mediaMaintenance, setMediaMaintenance] = useState<MediaMaintenance | null>(null);
  const [statusFailures, setStatusFailures] = useState<MaintenanceStatusFailures>(NO_MAINTENANCE_STATUS_FAILURES);
  const [statusLoaded, setStatusLoaded] = useState(false);
  const [managedStorage, setManagedStorage] = useState<ManagedStorageMaintenance>(initialManagedStorage);
  const [managedStorageStartPending, setManagedStorageStartPending] = useState(false);
  const [managedStorageCancelPending, setManagedStorageCancelPending] = useState(false);
  const [managedEnrollment, setManagedEnrollment] = useState<ManagedEnrollmentMaintenance>(initialManagedEnrollment);
  const [managedEnrollmentPending, setManagedEnrollmentPending] = useState(false);
  const [operationNotice, setOperationNotice] = useState<MaintenanceNotice | null>(null);
  const [collectionActiveSnapshotId, setCollectionActiveSnapshotId] = useState<string | null>(null);
  // One owner for the completion transition, shared by the guarded start write and
  // the poller, plus a generation that decides which in-flight status read may still
  // publish. Together they make a fast completion signal exactly once and stop an
  // older response from regressing the tracked state, which would duplicate it.
  const refreshCompletion = useRef(createRefreshCompletionTracker());
  const rulesCompletion = useRef(createRefreshCompletionTracker());
  // A saved-deck snapshot taken before a manual refresh, compared only when that
  // job succeeds. Left null when no refresh was started from this view, so an
  // update begun elsewhere never produces a guessed notice.
  const deckValidationBaseline = useRef<DeckValidationSnapshotResponse | null>(null);
  const rulesSucceeded = useRef(onRulesRefreshSucceeded);
  useEffect(() => {
    rulesSucceeded.current = onRulesRefreshSucceeded;
  }, [onRulesRefreshSucceeded]);
  const commanderProfileHead = useRef<string | null>(null);
  const commanderProfileRequest = useRef(0);
  const recheckCommanderProfileHead = useCallback(async () => {
    const request = ++commanderProfileRequest.current;
    const status = await readApiJson<unknown>("/api/commander-profile/status")
      .then((value) => parseWire(commanderProfileSetupStatusSchema, value))
      .catch(() => null);
    if (!status || request !== commanderProfileRequest.current) return;
    const { active } = status;
    const head = active ? `${active.profileId}@${active.installedAt}` : "none";
    const previous = commanderProfileHead.current;
    commanderProfileHead.current = head;
    if (previous !== null && previous !== head) rulesSucceeded.current?.();
  }, []);

  useEffect(() => {
    if (!serviceAvailable) return;
    void recheckCommanderProfileHead();
    window.addEventListener("focus", recheckCommanderProfileHead);
    return () => {
      window.removeEventListener("focus", recheckCommanderProfileHead);
      commanderProfileRequest.current += 1;
    };
  }, [recheckCommanderProfileHead, serviceAvailable]);
  const statusReadGeneration = useRef(0);
  // Storage reads carry their own generation so an optional endpoint can never
  // retire the catalog/backup/rules/media result, or publish over a start/cancel
  // acknowledgement that already owns the visible observation state.
  const storageStatusGeneration = useRef(0);
  const storageStartPending = useRef(false);
  const storageCancelPending = useRef(false);
  const managedStorageRef = useRef(managedStorage);
  managedStorageRef.current = managedStorage;
  // Reads decide unknown versus stale from the values still on screen.
  const catalogMaintenanceRef = useRef(catalogMaintenance);
  catalogMaintenanceRef.current = catalogMaintenance;
  const backupMaintenanceRef = useRef(backupMaintenance);
  backupMaintenanceRef.current = backupMaintenance;
  const mediaMaintenanceRef = useRef(mediaMaintenance);
  mediaMaintenanceRef.current = mediaMaintenance;
  const rulesMaintenanceRef = useRef(rulesMaintenance);
  rulesMaintenanceRef.current = rulesMaintenance;
  // Enrollment reads own a generation so a poll that began before an explicit
  // enroll/unenroll acknowledgement cannot publish the older status over it.
  const enrollmentStatusGeneration = useRef(0);
  const enrollmentPending = useRef(false);
  // Kept in a ref so loadMaintenance keeps a stable identity and the polling
  // effect re-subscribes only when a running state actually changes.
  const refreshSucceeded = useRef(onCatalogRefreshSucceeded);
  useEffect(() => {
    refreshSucceeded.current = onCatalogRefreshSucceeded;
  }, [onCatalogRefreshSucceeded]);

  // Cheap single-row head read. It deliberately never loads the collection page
  // just to enable the export link. A failed or unusable response leaves the
  // export disabled rather than guessing an empty-but-valid collection.
  const reloadCollectionHead = useCallback(async () => {
    try {
      const status = parseWire(collectionHeadStatusSchema, await readApiJson("/api/collection/status"));
      setCollectionActiveSnapshotId(status.activeSnapshotId);
    } catch {
      setCollectionActiveSnapshotId(null);
    }
  }, []);

  // Read-only; a failure is unknown, never an empty list of changed decks.
  const readDeckValidationSnapshot = useCallback(async () => {
    try {
      return parseWire(deckValidationSnapshotResponseSchema, await readApiJson("/api/decks/validation-snapshot"));
    } catch {
      return null;
    }
  }, []);

  const reportDeckChanges = useCallback(
    async (update: DeckValidationUpdate) => {
      const before = deckValidationBaseline.current;
      deckValidationBaseline.current = null;
      if (!before) return;
      const after = await readDeckValidationSnapshot();
      const message = after
        ? deckValidationChangeNotice(before, after, update)
        : `${maintenanceUpdateLabel(update)} finished, but saved decks couldn't be checked.`;
      if (message) setOperationNotice({ kind: "info", message });
    },
    [readDeckValidationSnapshot],
  );

  // The cheap GET only reports the service's process-local state. It never
  // starts an observation, so this read is safe to repeat from the shared poller.
  const readManagedStorageStatus = useCallback(async (generation: number) => {
    try {
      const status = parseWire(managedBackupStorageStatusSchema, await readApiJson("/api/system/storage/status"));
      if (generation !== storageStatusGeneration.current) return;
      setManagedStorage({ status, availability: "available", unavailableReason: null, error: null });
    } catch (error) {
      if (generation !== storageStatusGeneration.current) return;
      const unavailableReason = managedStorageUnavailableReason(error);
      if (unavailableReason) {
        setManagedStorage({ status: null, availability: "unavailable", unavailableReason, error: null });
        return;
      }
      const message = (error as Error).message;
      setManagedStorage((current) =>
        current.availability === "available"
          ? { ...current, error: message }
          : { status: null, availability: "error", unavailableReason: null, error: message },
      );
    }
  }, []);

  const refreshManagedStorageStatus = useCallback(async () => {
    await readManagedStorageStatus((storageStatusGeneration.current += 1));
  }, [readManagedStorageStatus]);

  // A status GET never enrolls or unenrolls anything. It is deliberately
  // tolerant: an older app version without the route reports a quiet
  // one-line unavailability instead of blocking the Backups view.
  const readManagedEnrollmentStatus = useCallback(async (generation: number) => {
    try {
      const status = parseWire(
        managedBackupEnrollmentStatusSchema,
        await readApiJson("/api/system/backup/managed/status"),
      );
      if (generation !== enrollmentStatusGeneration.current) return;
      setManagedEnrollment({ status, availability: "available", error: null });
    } catch (error) {
      if (generation !== enrollmentStatusGeneration.current) return;
      const message =
        error instanceof ApiError && error.status === 404
          ? "Backup replacement is not available in this app version."
          : (error as Error).message;
      setManagedEnrollment((current) =>
        current.availability === "available"
          ? { ...current, error: message }
          : { status: null, availability: "error", error: message },
      );
    }
  }, []);

  const refreshManagedEnrollmentStatus = useCallback(async () => {
    await readManagedEnrollmentStatus((enrollmentStatusGeneration.current += 1));
  }, [readManagedEnrollmentStatus]);

  const reportManagedStorageError = useCallback((message: string) => {
    setManagedStorage((current) =>
      current.availability === "available"
        ? { ...current, error: message }
        : { status: null, availability: "error", unavailableReason: null, error: message },
    );
  }, []);

  const loadMaintenance = useCallback(async () => {
    const generation = (statusReadGeneration.current += 1);
    // Start the tolerant storage read beside the required reads. A missing or
    // failing optional endpoint must not block or regress the other statuses.
    void readManagedStorageStatus((storageStatusGeneration.current += 1));
    void readManagedEnrollmentStatus((enrollmentStatusGeneration.current += 1));
    const reads = await readMaintenanceStatuses();
    // A newer status read, or a refresh start, already took ownership: this
    // response describes an earlier moment, so it may not regress the visible
    // state or the tracked completion transition.
    if (generation !== statusReadGeneration.current) return;
    const nextCatalog = reads.catalog.status === "fulfilled" ? reads.catalog.value : null;
    const nextBackup = reads.backup.status === "fulfilled" ? reads.backup.value : null;
    const nextMedia = reads.media.status === "fulfilled" ? reads.media.value : null;
    const nextRules = reads.rules.status === "fulfilled" ? reads.rules.value : null;
    if (nextCatalog) setCatalogMaintenance(nextCatalog);
    if (nextBackup) setBackupMaintenance(nextBackup);
    if (nextMedia) setMediaMaintenance(nextMedia);
    if (nextRules) setRulesMaintenance(nextRules);
    if (nextRules && rulesCompletion.current.observe(nextRules.refresh.state)) {
      rulesSucceeded.current?.();
      void reportDeckChanges("rules");
    }
    // A completed catalog refresh can change sourced prices and set membership,
    // so reload the visible collection data instead of showing stale values.
    if (nextCatalog && refreshCompletion.current.observe(nextCatalog.refresh.state)) {
      refreshSucceeded.current();
      void recheckCommanderProfileHead();
      void reportDeckChanges("catalog");
    }
    // A failed read leaves that section's last loaded value in place and is
    // named here; an unloaded section is unknown, never "no data".
    const failures = maintenanceStatusFailures(reads, {
      catalog: catalogMaintenanceRef.current,
      backup: backupMaintenanceRef.current,
      media: mediaMaintenanceRef.current,
      rules: rulesMaintenanceRef.current,
    });
    setStatusFailures(failures);
    setStatusLoaded(true);
    // A failed read is shown from statusFailures, so a running-job notice stays.
    if (failures.catalog || failures.backup || failures.media || failures.rules) return;
    if (
      !isMaintenanceRunning({
        catalogMaintenance: nextCatalog,
        backupMaintenance: nextBackup,
        mediaMaintenance: nextMedia,
        rulesMaintenance: nextRules,
      })
    ) {
      setOperationNotice(null);
    }
  }, [readManagedEnrollmentStatus, readManagedStorageStatus, recheckCommanderProfileHead, reportDeckChanges]);

  useEffect(() => {
    if (!serviceAvailable) return;
    void loadMaintenance();
    void reloadCollectionHead();
  }, [loadMaintenance, reloadCollectionHead, serviceAvailable]);

  // Poll only while an operation is running: a terminal state clears the interval,
  // so an idle app never keeps a status poller alive. The storage observation uses
  // this same controller interval, never a second per-tool poller.
  const running = isMaintenanceRunning({
    catalogMaintenance,
    backupMaintenance,
    mediaMaintenance,
    rulesMaintenance,
    managedStorage,
  });
  // The job notice wins while a job runs; otherwise a status-read failure is the
  // visible notice and clears as soon as the next read succeeds.
  const visibleOperationNotice = visibleMaintenanceNotice(operationNotice, statusFailures, running);
  const operationMessage = visibleOperationNotice?.message ?? "";
  useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(() => void loadMaintenance(), 1_000);
    return () => window.clearInterval(timer);
  }, [loadMaintenance, running]);

  // A read failure with no job to poll needs its own retry, otherwise a one-off
  // failure would leave its notice on screen until some unrelated read happens.
  useEffect(() => {
    if (!serviceAvailable || running || !maintenanceStatusFailureNotice(statusFailures)) return;
    const timer = window.setTimeout(() => void loadMaintenance(), 5_000);
    return () => window.clearTimeout(timer);
  }, [loadMaintenance, running, serviceAvailable, statusFailures]);

  // A start or check refused because another job is running is information: the
  // job it names is picked up for polling so the notice clears when that job ends.
  const reportRequestFailure = useCallback(
    async (error: unknown, section: SettingsSection, reloadStatus = false) => {
      const message = (error as Error).message;
      if (error instanceof ApiError && error.status === 409) {
        await loadMaintenance();
        setOperationNotice({ kind: "info", message, section });
        return;
      }
      if (reloadStatus) await loadMaintenance();
      setOperationNotice({ kind: "error", message, section });
    },
    [loadMaintenance],
  );

  const startRulesRefresh = useCallback(async () => {
    setOperationNotice(null);
    deckValidationBaseline.current = await readDeckValidationSnapshot();
    try {
      const accepted = parseWire(
        commanderFactsStatusResponseSchema,
        await writeApiJson("/api/rules-data/refresh", { method: "POST", body: {}, writeToken }),
      );
      statusReadGeneration.current += 1;
      rulesCompletion.current.acceptStart(accepted.refresh.state);
      setRulesMaintenance(accepted);
      setStatusFailures((current) => ({ ...current, rules: null }));
      setOperationNotice({
        kind: "info",
        message: "Rules-data refresh started. Your saved facts remain available until the new facts pass validation.",
      });
    } catch (error) {
      deckValidationBaseline.current = null;
      await reportRequestFailure(error, "rules");
    }
  }, [readDeckValidationSnapshot, reportRequestFailure, writeToken]);
  const cancelRulesRefresh = useCallback(async () => {
    setOperationNotice(null);
    try {
      await writeApiJson("/api/rules-data/refresh/cancel", { method: "POST", body: {}, writeToken });
      setOperationNotice({ kind: "info", message: "Cancelling rules-data refresh. Saved facts remain active." });
      await loadMaintenance();
    } catch (error) {
      setOperationNotice({ kind: "error", message: (error as Error).message, section: "rules" });
    }
  }, [loadMaintenance, writeToken]);

  const startRefresh = useCallback(async () => {
    setOperationNotice(null);
    deckValidationBaseline.current = await readDeckValidationSnapshot();
    try {
      const body = await writeApiJson<unknown>("/api/catalog/refresh", {
        method: "POST",
        body: {},
        writeToken,
      });
      const accepted = parseWire(catalogStatusResponseSchema, body);
      // The accepted run is owned immediately, and any status read that began
      // before this start is retired. Neither can then overwrite the running state
      // this start published, and the run that follows is compared against the
      // state the start returned instead of the last polled state.
      statusReadGeneration.current += 1;
      refreshCompletion.current.acceptStart(accepted.refresh.state);
      setCatalogMaintenance(accepted);
      setStatusFailures((current) => ({ ...current, catalog: null }));
      setOperationNotice({
        kind: "info",
        message: "Updating card data. You can keep using the app while it runs.",
      });
    } catch (error) {
      deckValidationBaseline.current = null;
      await reportRequestFailure(error, "card-data");
    }
  }, [readDeckValidationSnapshot, reportRequestFailure, writeToken]);

  const cancelRefresh = useCallback(async () => {
    setOperationNotice(null);
    try {
      await writeApiJson<{ error?: string }>("/api/catalog/refresh/cancel", {
        method: "POST",
        body: {},
        writeToken,
      });
      setOperationNotice({ kind: "info", message: "Cancelling the refresh. Your saved catalog remains active." });
      await loadMaintenance();
    } catch (error) {
      setOperationNotice({ kind: "error", message: (error as Error).message, section: "card-data" });
    }
  }, [loadMaintenance, writeToken]);

  // A metadata-only check: it never downloads or changes the catalog, so it only
  // updates the persisted check result in the guard-protected status answer.
  const checkCatalog = useCallback(async () => {
    setOperationNotice(null);
    setCatalogCheckPending(true);
    try {
      const accepted = parseWire(
        catalogStatusResponseSchema,
        await writeApiJson("/api/catalog/check", { method: "POST", body: {}, writeToken }),
      );
      statusReadGeneration.current += 1;
      setCatalogMaintenance(accepted);
      setStatusFailures((current) => ({ ...current, catalog: null }));
    } catch (error) {
      await reportRequestFailure(error, "card-data");
    } finally {
      setCatalogCheckPending(false);
    }
  }, [reportRequestFailure, writeToken]);

  const startBackup = useCallback(
    async (destinationReviewId?: string, persistDestination = false) => {
      setOperationNotice(null);
      try {
        const body = parseWire(
          backupStatusResponseSchema,
          await writeApiJson("/api/system/backup", {
            method: "POST",
            body: destinationReviewId
              ? { destinationReviewId, ...(persistDestination ? { persistDestination: true } : {}) }
              : {},
            writeToken,
          }),
        );
        statusReadGeneration.current += 1;
        setBackupMaintenance(body);
        setStatusFailures((current) => ({ ...current, backup: null }));
        setOperationNotice({
          kind: "info",
          message: "Creating and verifying a complete local backup. You can keep using the collection while it runs.",
        });
        return true;
      } catch (error) {
        // A lost acknowledgement can still hide an accepted job. Re-read status
        // without automatically repeating a backup or spending another review.
        await reportRequestFailure(error, "backups", true);
        return false;
      }
    },
    [reportRequestFailure, writeToken],
  );

  const startMediaHydration = useCallback(
    async (selection: PictureSelection) => {
      setOperationNotice(null);
      try {
        const body = await writeApiJson<MediaMaintenance | { error?: string }>("/api/media/hydrate/collection", {
          method: "POST",
          body: selection,
          writeToken,
        });
        if (!("hydrate" in body)) throw new Error("error" in body ? body.error : "Image caching could not start.");
        setMediaMaintenance(body);
        setStatusFailures((current) => ({ ...current, media: null }));
        setOperationNotice({
          kind: "info",
          message: "Saving the selected pictures. You can keep using the app while it runs.",
        });
      } catch (error) {
        await reportRequestFailure(error, "collection-images");
      }
    },
    [reportRequestFailure, writeToken],
  );

  const cancelMediaHydration = useCallback(async () => {
    setOperationNotice(null);
    try {
      await writeApiJson<{ error?: string }>("/api/media/hydrate/collection/cancel", {
        method: "POST",
        body: {},
        writeToken,
      });
      setOperationNotice({ kind: "info", message: "Cancelling image caching. Images already saved stay available." });
      await loadMaintenance();
    } catch (error) {
      setOperationNotice({ kind: "error", message: (error as Error).message, section: "collection-images" });
    }
  }, [loadMaintenance, writeToken]);

  const removeMediaPictures = useCallback(
    async (selection: PictureSelection) => {
      try {
        const body = await writeApiJson<unknown>("/api/media/remove", {
          method: "POST",
          body: selection,
          writeToken,
        });
        return parseWire(pictureRemovalSchema, body);
      } catch (error) {
        if (error instanceof ApiError && error.message === `Request failed (${error.status})`) {
          throw new Error("The pictures could not be removed.");
        }
        throw error;
      }
    },
    [writeToken],
  );

  // An explicit guarded start. One synchronous ref guards the POST so a double
  // click cannot create a second job, and the accepted running status owns the
  // visible state immediately. A failure re-reads status without repeating it.
  const startStorageObservation = useCallback(async () => {
    if (storageStartPending.current) return;
    const current = managedStorageRef.current;
    if (current.availability !== "available" || current.status?.supported !== true) return;
    if (current.status.observation.state === "running") return;
    storageStartPending.current = true;
    setManagedStorageStartPending(true);
    const token = writeToken || (await requestWriteToken());
    if (!token) {
      storageStartPending.current = false;
      setManagedStorageStartPending(false);
      reportManagedStorageError(SERVICE_DOWN_MESSAGE);
      return;
    }
    storageStatusGeneration.current += 1;
    setManagedStorage((state) => ({ ...state, error: null }));
    try {
      const accepted = parseWire(
        managedBackupStorageStatusSchema,
        await writeApiJson("/api/system/storage/observe", { method: "POST", body: {}, writeToken: token }),
      );
      storageStatusGeneration.current += 1;
      setManagedStorage({ status: accepted, availability: "available", unavailableReason: null, error: null });
    } catch (error) {
      const message = (error as Error).message;
      const recheckGeneration = (storageStatusGeneration.current += 1);
      await readManagedStorageStatus(recheckGeneration);
      if (recheckGeneration === storageStatusGeneration.current) {
        setManagedStorage((state) => (state.availability === "available" ? { ...state, error: message } : state));
      }
    } finally {
      storageStartPending.current = false;
      setManagedStorageStartPending(false);
    }
  }, [readManagedStorageStatus, reportManagedStorageError, writeToken]);

  // Cancellation is a request, not a settlement. The 202 acknowledgement keeps
  // the running observation (with cancelRequested) until the provider/child
  // actually settles and the shared poller reports cancelled.
  const cancelStorageObservation = useCallback(async () => {
    if (storageCancelPending.current) return;
    if (!isManagedStorageRunning(managedStorageRef.current)) return;
    storageCancelPending.current = true;
    setManagedStorageCancelPending(true);
    const token = writeToken || (await requestWriteToken());
    if (!token) {
      storageCancelPending.current = false;
      setManagedStorageCancelPending(false);
      reportManagedStorageError(SERVICE_DOWN_MESSAGE);
      return;
    }
    storageStatusGeneration.current += 1;
    setManagedStorage((state) => ({ ...state, error: null }));
    try {
      const accepted = parseWire(
        managedBackupStorageStatusSchema,
        await writeApiJson("/api/system/storage/observe/cancel", { method: "POST", body: {}, writeToken: token }),
      );
      storageStatusGeneration.current += 1;
      setManagedStorage({ status: accepted, availability: "available", unavailableReason: null, error: null });
    } catch (error) {
      const message = (error as Error).message;
      const recheckGeneration = (storageStatusGeneration.current += 1);
      await readManagedStorageStatus(recheckGeneration);
      if (recheckGeneration === storageStatusGeneration.current) {
        setManagedStorage((state) => (state.availability === "available" ? { ...state, error: message } : state));
      }
    } finally {
      storageCancelPending.current = false;
      setManagedStorageCancelPending(false);
    }
  }, [readManagedStorageStatus, reportManagedStorageError, writeToken]);

  // One guarded write path for both directions. A synchronous ref stops a
  // double click from sending two enrollment changes, and a failure re-reads the
  // authoritative status without inferring enrollment from the error.
  const changeManagedEnrollment = useCallback(
    async (action: "enroll" | "unenroll") => {
      if (enrollmentPending.current) return false;
      enrollmentPending.current = true;
      setManagedEnrollmentPending(true);
      const token = writeToken || (await requestWriteToken());
      if (!token) {
        enrollmentPending.current = false;
        setManagedEnrollmentPending(false);
        setManagedEnrollment((current) => ({
          ...current,
          error: SERVICE_DOWN_MESSAGE,
        }));
        return false;
      }
      enrollmentStatusGeneration.current += 1;
      setManagedEnrollment((current) => ({ ...current, error: null }));
      try {
        const status = parseWire(
          managedBackupEnrollmentStatusSchema,
          await writeApiJson(managedEnrollmentEndpoints[action], {
            method: "POST",
            body: managedEnrollmentConfirmation(),
            writeToken: token,
          }),
        );
        const acceptedGeneration = (enrollmentStatusGeneration.current += 1);
        setManagedEnrollment({ status, availability: "available", error: null });
        // The change response omits the drive comparison and last verified date.
        await readManagedEnrollmentStatus(acceptedGeneration);
        return true;
      } catch (error) {
        const message = (error as Error).message;
        const recheckGeneration = (enrollmentStatusGeneration.current += 1);
        await readManagedEnrollmentStatus(recheckGeneration);
        if (recheckGeneration === enrollmentStatusGeneration.current) {
          setManagedEnrollment((current) => ({ ...current, error: message }));
        }
        return false;
      } finally {
        enrollmentPending.current = false;
        setManagedEnrollmentPending(false);
      }
    },
    [readManagedEnrollmentStatus, writeToken],
  );
  const enrollManagedReplacement = useCallback(() => changeManagedEnrollment("enroll"), [changeManagedEnrollment]);
  const unenrollManagedReplacement = useCallback(() => changeManagedEnrollment("unenroll"), [changeManagedEnrollment]);

  return {
    rulesMaintenance,
    startRulesRefresh,
    cancelRulesRefresh,
    recheckCommanderProfileHead,
    catalogMaintenance,
    backupMaintenance,
    mediaMaintenance,
    statusFailures,
    statusLoaded,
    managedStorage,
    managedStorageStartPending,
    managedStorageCancelPending,
    managedEnrollment,
    managedEnrollmentPending,
    operationMessage,
    operationNotice: visibleOperationNotice,
    collectionActiveSnapshotId,
    startRefresh,
    cancelRefresh,
    catalogCheckPending,
    checkCatalog,
    startBackup,
    startMediaHydration,
    cancelMediaHydration,
    removeMediaPictures,
    startStorageObservation,
    cancelStorageObservation,
    refreshManagedStorageStatus,
    enrollManagedReplacement,
    unenrollManagedReplacement,
    refreshManagedEnrollmentStatus,
    notifyCollectionChanged: reloadCollectionHead,
  };
}
