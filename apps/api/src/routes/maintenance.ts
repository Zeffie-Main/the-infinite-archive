import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { basename, join } from "node:path";
import type {
  CatalogMaintenanceStore,
  DatabaseConnection,
  ManagedBackupRunContext,
  VerifiedBackup,
} from "@mtg-tool/data";
import {
  backupCapacitySchema,
  type ManagedBackupEnrollmentStatus,
  type ManagedBackupLocation,
  managedBackupEnrollRequestSchema,
  managedBackupUnenrollRequestSchema,
} from "@mtg-tool/shared";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { assertFolderWritable, isFolderMissing, plainFolderError } from "../backup-folder.js";
import type { ManagedBackupContextResolution, ManagedBackupContextResolver } from "../managed-backup-retirement.js";
import {
  type AutomaticBackupSetting,
  type BackupControls,
  type BackupState,
  isStorageFullError,
  STORAGE_FULL_RESPONSE,
} from "./shared.js";

/**
 * Trusted server-side enrollment owner. It binds the persisted selection and
 * derives the quarantine location; renderer input never supplies a path.
 */
export interface ManagedBackupEnrollmentService {
  status(): Promise<ManagedBackupEnrollmentStatus>;
  enroll(): Promise<ManagedBackupEnrollmentStatus>;
  unenroll(): Promise<ManagedBackupEnrollmentStatus>;
  contextFor(destinationDirectory: string): Promise<ManagedBackupRunContext | undefined>;
  /** Read-only volume comparison for a candidate folder; optional for a layout that cannot compare. */
  backupLocation?(destinationDirectory: string): Promise<ManagedBackupLocation>;
  /** Persisted "back up automatically when the tool starts" choice; off by default. */
  autoBackupStatus?(): Promise<AutomaticBackupSetting>;
  setAutoBackup?(enabled: boolean): Promise<AutomaticBackupSetting>;
}

export interface MaintenanceRouteControls {
  /**
   * The launch's single automatic attempt. It uses the same managed backup job
   * and one-writer rules as the manual start, refuses when no managed folder is
   * available, and never retries by itself.
   */
  startAutomaticBackup(signal?: AbortSignal): Promise<{ accepted: boolean; reason?: string }>;
}

export interface MaintenanceDeps {
  catalog: DatabaseConnection | undefined;
  maintenanceStore?: CatalogMaintenanceStore;
  /** Any maintenance job except catalog verification. */
  otherMaintenanceRunning?: () => boolean;
  /** Reported separately so a refusal names verification instead of the generic job. */
  verificationRunning?: () => boolean;
  now: () => Date;
  backup: BackupControls;
  backupRunner: (connection: DatabaseConnection, backupPath: string) => Promise<VerifiedBackup>;
  backupDirectory: string;
  getBackupDirectory?: () => string;
  setBackupDirectory?: (directory: string) => Promise<void>;
  managedBackupEnrollment?: ManagedBackupEnrollmentService;
  /** The one status/start decision; one-time reviews never use it. */
  managedBackupContextResolver?: ManagedBackupContextResolver;
}

export function registerMaintenanceRoutes(app: FastifyInstance, deps: MaintenanceDeps): MaintenanceRouteControls {
  type DestinationReview = Awaited<ReturnType<NonNullable<CatalogMaintenanceStore["reviewBackupDestination"]>>>;
  const reviews = new Map<string, { review: DestinationReview; expiresAt: number }>();
  const reviewSupported = () => !!deps.maintenanceStore?.reviewBackupDestination;
  function purgeReviews() {
    const now = deps.now().getTime();
    for (const [id, value] of reviews) if (value.expiresAt <= now) reviews.delete(id);
    while (reviews.size > 16) reviews.delete(reviews.keys().next().value!);
  }
  const configuredBackupDirectory = () => deps.getBackupDirectory?.() ?? deps.backupDirectory;
  const statusResponse = () => ({
    backup: deps.backup.state,
    destinationReviewSupported: reviewSupported(),
    configuredDirectory: configuredBackupDirectory() || undefined,
  });
  const resolveBackupContext = async (
    destinationDirectory: string,
    status?: ManagedBackupEnrollmentStatus,
  ): Promise<ManagedBackupContextResolution | undefined> => {
    if (!deps.managedBackupContextResolver) return undefined;
    try {
      return await deps.managedBackupContextResolver(destinationDirectory, status);
    } catch (error) {
      return { state: "refused", reason: plainFolderError(error) };
    }
  };
  app.get("/api/system/backup/status", { config: { splitStore: "maintenance" } }, async (_request, reply) => {
    if (!deps.catalog && !deps.maintenanceStore) return reply.code(503).send({ error: "Catalog unavailable" });
    return statusResponse();
  });

  app.get(
    "/api/system/backup/destination/capability",
    { config: { splitStore: "maintenance" } },
    async (_request, reply) => {
      if (!deps.catalog && !deps.maintenanceStore) return reply.code(503).send({ error: "Catalog unavailable" });
      return {
        persistenceSupported: !!deps.setBackupDirectory,
        configuredDirectory: configuredBackupDirectory() || undefined,
      };
    },
  );

  // Read-only pre-enrollment check for the folder chooser: it compares the
  // candidate with the live store and never creates, enrolls or writes.
  app.get(
    "/api/system/backup/destination/location",
    { config: { splitStore: "maintenance" } },
    async (request, reply) => {
      const parsed = z.strictObject({ directory: z.string().min(1).max(4096) }).safeParse(request.query);
      if (!parsed.success) return reply.code(400).send({ error: "Enter an absolute local backup folder" });
      const enrollment = deps.managedBackupEnrollment;
      return {
        backupLocation: enrollment?.backupLocation ? await enrollment.backupLocation(parsed.data.directory) : "unknown",
      };
    },
  );

  const enrollmentStatus = async (): Promise<ManagedBackupEnrollmentStatus> => {
    if (!deps.managedBackupEnrollment)
      return {
        supported: false,
        reason: "This installation cannot remember a backup folder, so managed replacement is unavailable.",
      };
    try {
      const status = await deps.managedBackupEnrollment.status();
      if (!status.supported) return status;
      // The same resolver that gates both starts decides the UI line. A refusal
      // keeps its reason and the release controls; only an automatic context
      // hides the enrollment controls.
      const resolution = await resolveBackupContext(configuredBackupDirectory(), status);
      if (resolution?.state === "refused") return { ...status, automaticRetirement: false, reason: resolution.reason };
      return { ...status, automaticRetirement: resolution?.state === "resolved" && resolution.automatic };
    } catch (error) {
      return { supported: true, enrolled: false, reason: plainFolderError(error) };
    }
  };
  const maintenanceBusy = () =>
    !!deps.backup.task ||
    !!deps.backup.reviewTask ||
    !!deps.backup.enrollmentTask ||
    !!deps.otherMaintenanceRunning?.() ||
    !!deps.verificationRunning?.();
  const rejectQuery = (request: FastifyRequest, reply: FastifyReply) => {
    if (typeof request.query === "object" && request.query !== null && Object.keys(request.query).length > 0) {
      reply.code(400).send({ error: "Backup replacement accepts no query parameters" });
      return true;
    }
    return false;
  };

  // Manual and automatic starts share this queued work. The caller owns the slot
  // claim and releases it through `releaseStart` even when the worker fails.
  function queueBackup(input: {
    startedAt: string;
    fileName: string;
    destinationDirectory: string;
    review?: DestinationReview;
    managedContext?: ManagedBackupRunContext;
    persistDestination: boolean;
    activeCatalog?: DatabaseConnection;
    releaseStart: () => void;
    signal?: AbortSignal;
  }): void {
    const backupPath = join(input.destinationDirectory, input.fileName);
    const runningState: BackupState = {
      state: "running",
      startedAt: input.startedAt,
      fileName: input.fileName,
      destinationDirectory: input.destinationDirectory,
      ...(input.managedContext ? { managed: true, phase: "copying" } : {}),
    };
    deps.backup.state = runningState;
    deps.backup.task = Promise.resolve().then(async () => {
      try {
        if (input.persistDestination) {
          try {
            await deps.setBackupDirectory!(input.destinationDirectory);
          } catch (error) {
            throw new Error(`Backup folder could not be saved; no backup was created. ${plainFolderError(error)}`);
          }
        }
        // A remembered folder existed when it was saved, so only a layout that cannot remember one creates it here.
        if (!input.review && !input.managedContext && !deps.managedBackupEnrollment)
          await mkdir(input.destinationDirectory, { recursive: true });
        const backup = deps.maintenanceStore
          ? await deps.maintenanceStore.backup(
              backupPath,
              input.review,
              input.managedContext
                ? {
                    managedContext: input.managedContext,
                    onVerifying: () => {
                      if (deps.backup.state === runningState)
                        deps.backup.state = { ...deps.backup.state, phase: "verifying" };
                    },
                    ...(input.signal ? { signal: input.signal } : {}),
                  }
                : input.signal
                  ? { signal: input.signal }
                  : {},
            )
          : await deps.backupRunner(input.activeCatalog!, backupPath).then((result) => ({
              backupPath: result.backupPath,
              databaseSha256: result.manifest.databaseSha256,
              schemaVersion: result.manifest.schemaVersion,
            }));
        deps.backup.state = {
          state: "succeeded",
          startedAt: input.startedAt,
          completedAt: deps.now().toISOString(),
          fileName: basename(backup.backupPath),
          destinationDirectory: input.destinationDirectory,
          databaseSha256: backup.databaseSha256,
          ...("schemaVersion" in backup && backup.schemaVersion !== undefined
            ? { schemaVersion: backup.schemaVersion }
            : {}),
          ...("bundleFormat" in backup ? { bundleFormat: backup.bundleFormat, bundleId: backup.bundleId } : {}),
          ...(input.managedContext ? { managed: true } : {}),
          ...("managedReplacement" in backup && backup.managedReplacement
            ? { managedReplacement: backup.managedReplacement }
            : {}),
        };
      } catch (error) {
        deps.backup.state = {
          state: "failed",
          startedAt: input.startedAt,
          completedAt: deps.now().toISOString(),
          fileName: input.fileName,
          destinationDirectory: input.destinationDirectory,
          ...(input.managedContext ? { managed: true } : {}),
          error: plainFolderError(error),
          ...(() => {
            const capacity = backupCapacitySchema.safeParse(
              error && typeof error === "object" && "capacity" in error ? error.capacity : undefined,
            );
            return capacity.success ? { capacity: capacity.data } : {};
          })(),
        };
      } finally {
        deps.backup.task = undefined;
        input.releaseStart();
      }
    });
  }

  function claimBackupSlot(): { releaseStart: () => void } {
    let releaseStart!: () => void;
    deps.backup.task = new Promise<void>((done) => {
      releaseStart = done;
    });
    return { releaseStart };
  }

  async function startAutomaticBackup(signal?: AbortSignal): Promise<{ accepted: boolean; reason?: string }> {
    if (!deps.catalog && !deps.maintenanceStore) return { accepted: false, reason: "Catalog unavailable" };
    if (deps.backup.task) return { accepted: false, reason: "A verified backup is already running" };
    if (deps.backup.reviewTask)
      return { accepted: false, reason: "Wait for the backup folder review before starting a backup" };
    if (deps.backup.enrollmentTask)
      return { accepted: false, reason: "Wait for the backup folder enrollment change before starting a backup" };
    if (deps.otherMaintenanceRunning?.() || deps.verificationRunning?.())
      return { accepted: false, reason: "Another update or backup is running. Try again when it finishes." };
    if (!deps.managedBackupEnrollment)
      return {
        accepted: false,
        reason: "Managed backup replacement is unavailable for this storage layout.",
      };
    const { releaseStart } = claimBackupSlot();
    try {
      const destinationDirectory = configuredBackupDirectory();
      const resolution = await resolveBackupContext(destinationDirectory);
      if (resolution?.state === "refused" || resolution?.state === "unreadable") {
        deps.backup.task = undefined;
        releaseStart();
        return { accepted: false, reason: resolution.reason };
      }
      if (!resolution || resolution.state !== "resolved") {
        // A saved refusal or a genuinely missing folder both skip with the
        // service's own reason; no second retention path is started here.
        let reason =
          "No managed backup folder is available. Turn on backup replacement for a folder before automatic backups can run.";
        try {
          const status = await deps.managedBackupEnrollment.status();
          if (status.supported && status.reason) reason = status.reason;
        } catch {
          // Keep the generic reason; the caller still sees a skip, not a start.
        }
        deps.backup.task = undefined;
        releaseStart();
        return { accepted: false, reason };
      }
      const managedContext = resolution.context;
      if (signal?.aborted) {
        deps.backup.task = undefined;
        releaseStart();
        return { accepted: false, reason: "Automatic backup was cancelled" };
      }
      const startedAt = deps.now().toISOString();
      queueBackup({
        startedAt,
        fileName: `mtg-tool-${startedAt.replaceAll(":", "-")}-${randomUUID().slice(0, 8)}.bundle`,
        destinationDirectory,
        managedContext,
        persistDestination: false,
        activeCatalog: deps.catalog,
        releaseStart,
        signal,
      });
      return { accepted: true };
    } catch (error) {
      deps.backup.task = undefined;
      releaseStart();
      return { accepted: false, reason: plainFolderError(error) };
    }
  }

  app.get("/api/system/backup/auto/status", { config: { splitStore: "maintenance" } }, async (request, reply) => {
    if (rejectQuery(request, reply)) return;
    if (!deps.managedBackupEnrollment?.autoBackupStatus)
      return {
        supported: false,
        enabled: false,
        state: deps.backup.automatic.state,
        reason: "Automatic backup is unavailable for this storage layout.",
      };
    try {
      const setting = await deps.managedBackupEnrollment.autoBackupStatus();
      return {
        ...setting,
        state: deps.backup.automatic.state,
        ...((deps.backup.automatic.reason ?? setting.reason)
          ? { reason: deps.backup.automatic.reason ?? setting.reason }
          : {}),
      };
    } catch (error) {
      return {
        supported: true,
        enabled: false,
        state: deps.backup.automatic.state,
        reason: plainFolderError(error),
      };
    }
  });

  app.post("/api/system/backup/auto", { config: { splitStore: "maintenance" } }, async (request, reply) => {
    if (rejectQuery(request, reply)) return;
    if (!deps.managedBackupEnrollment?.setAutoBackup)
      return reply.code(501).send({ error: "Automatic backup is unavailable for this storage layout." });
    if (maintenanceBusy())
      return reply.code(409).send({ error: "Wait for the current maintenance job, review or storage observation" });
    const parsed = z.strictObject({ enabled: z.boolean() }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Choose whether automatic backup is on or off" });
    try {
      return await deps.managedBackupEnrollment.setAutoBackup(parsed.data.enabled);
    } catch (error) {
      if (isStorageFullError(error)) return reply.code(507).send(STORAGE_FULL_RESPONSE);
      return reply.code(409).send({ error: plainFolderError(error) });
    }
  });

  app.get("/api/system/backup/managed/status", { config: { splitStore: "maintenance" } }, async (request, reply) => {
    if (rejectQuery(request, reply)) return;
    return enrollmentStatus();
  });

  app.post("/api/system/backup/managed/enroll", { config: { splitStore: "maintenance" } }, async (request, reply) => {
    if (rejectQuery(request, reply)) return;
    if (!deps.managedBackupEnrollment)
      return reply.code(501).send({
        error: "Managed backup replacement is unavailable for this storage layout.",
      });
    if (maintenanceBusy())
      return reply.code(409).send({ error: "Wait for the current maintenance job, review or storage observation" });
    if (!managedBackupEnrollRequestSchema.safeParse(request.body).success)
      return reply
        .code(400)
        .send({ error: "Confirm that this folder should keep only the newest verified backup made by this app" });
    const work = deps.managedBackupEnrollment.enroll();
    const tracked = work.then(
      () => undefined,
      () => undefined,
    );
    deps.backup.enrollmentTask = tracked;
    try {
      return await work;
    } catch (error) {
      return reply.code(409).send({ error: plainFolderError(error) });
    } finally {
      if (deps.backup.enrollmentTask === tracked) deps.backup.enrollmentTask = undefined;
    }
  });

  app.post("/api/system/backup/managed/unenroll", { config: { splitStore: "maintenance" } }, async (request, reply) => {
    if (rejectQuery(request, reply)) return;
    if (!deps.managedBackupEnrollment)
      return reply.code(501).send({
        error: "Managed backup replacement is unavailable for this storage layout.",
      });
    if (maintenanceBusy())
      return reply.code(409).send({ error: "Wait for the current maintenance job, review or storage observation" });
    if (!managedBackupUnenrollRequestSchema.safeParse(request.body).success)
      return reply.code(400).send({ error: "Confirm that backup replacement should stop for this folder" });
    const work = deps.managedBackupEnrollment.unenroll();
    const tracked = work.then(
      () => undefined,
      () => undefined,
    );
    deps.backup.enrollmentTask = tracked;
    try {
      return await work;
    } catch (error) {
      return reply.code(409).send({ error: plainFolderError(error) });
    } finally {
      if (deps.backup.enrollmentTask === tracked) deps.backup.enrollmentTask = undefined;
    }
  });

  app.post(
    "/api/system/backup/destination/review",
    { config: { splitStore: "maintenance" } },
    async (request, reply) => {
      if (!deps.maintenanceStore?.reviewBackupDestination)
        return reply.code(501).send({
          error:
            "One-time backup folders are unavailable for this storage layout. The configured backup folder is unchanged.",
        });
      if (
        deps.backup.task ||
        deps.backup.reviewTask ||
        deps.backup.enrollmentTask ||
        deps.otherMaintenanceRunning?.() ||
        deps.verificationRunning?.()
      )
        return reply
          .code(409)
          .send({ error: "Wait for the current maintenance job, folder review or enrollment change" });
      const parsed = z.strictObject({ directory: z.string().min(1).max(4096) }).safeParse(request.body);
      if (!parsed.success) return reply.code(400).send({ error: "Enter an existing absolute local backup folder" });
      // A closed/aborted request must cancel the review rather than leave it
      // blocking the next one. The identity guard prevents this handler's late
      // cleanup from clearing a newer review's task marker.
      const controller = new AbortController();
      let tracked: Promise<void> | undefined;
      const cancel = () => {
        // Only the RESPONSE closing before it ended is a client disconnect. The
        // request's own 'close' fires once its body is consumed, on healthy
        // requests, so it must not be used here.
        if (reply.raw.writableEnded) return;
        controller.abort(new Error("Backup folder review was cancelled"));
        if (deps.backup.reviewTask === tracked) deps.backup.reviewTask = undefined;
      };
      reply.raw.once("close", cancel);
      request.raw.once("aborted", cancel);
      try {
        const work = deps.maintenanceStore
          .reviewBackupDestination(parsed.data.directory, { signal: controller.signal })
          .then(async (reviewed) => {
            controller.signal.throwIfAborted();
            await assertFolderWritable(reviewed.directory);
            return reviewed;
          });
        tracked = work.then(
          () => undefined,
          () => undefined,
        );
        deps.backup.reviewTask = tracked;
        const review = await work;
        // No nonce may be minted for a client that already went away.
        controller.signal.throwIfAborted();
        const capacity = backupCapacitySchema.parse(review.capacity);
        const expiresAt = Math.min(Date.parse(review.expiresAt), deps.now().getTime() + 5 * 60_000);
        if (!Number.isFinite(expiresAt) || expiresAt <= deps.now().getTime())
          throw new Error("Backup folder review expired; review it again");
        purgeReviews();
        const reviewId = randomUUID();
        reviews.set(reviewId, { review, expiresAt });
        purgeReviews();
        return { reviewId, directory: review.directory, capacity, expiresAt: new Date(expiresAt).toISOString() };
      } catch (error) {
        if (controller.signal.aborted) return reply.code(499).send({ error: "Backup folder review was cancelled" });
        return reply.code(400).send({ error: plainFolderError(error) });
      } finally {
        reply.raw.off("close", cancel);
        request.raw.off("aborted", cancel);
        if (deps.backup.reviewTask === tracked) deps.backup.reviewTask = undefined;
      }
    },
  );

  app.post("/api/system/backup", { config: { splitStore: "maintenance" } }, async (request, reply) => {
    if (!deps.catalog && !deps.maintenanceStore) return reply.code(503).send({ error: "Catalog unavailable" });
    if (deps.backup.task) return reply.code(409).send({ error: "A verified backup is already running" });
    if (deps.backup.reviewTask)
      return reply.code(409).send({ error: "Wait for the backup folder review before starting a backup" });
    if (deps.backup.enrollmentTask)
      return reply.code(409).send({ error: "Wait for the backup folder enrollment change" });
    if (deps.otherMaintenanceRunning?.())
      return reply.code(409).send({ error: "Another update or backup is running. Try again when it finishes." });
    if (deps.verificationRunning?.())
      return reply.code(409).send({
        error: "The app is still checking your card data. Try again in a few minutes.",
        code: "catalog-verification-running",
      });
    const parsed = z
      .strictObject({
        destinationReviewId: z.string().uuid().optional(),
        persistDestination: z.boolean().optional(),
      })
      .safeParse(request.body ?? {});
    if (!parsed.success)
      return reply.code(400).send({ error: "Use the configured backup folder or review a one-time folder first" });
    if (parsed.data.persistDestination && !parsed.data.destinationReviewId)
      return reply.code(400).send({ error: "Review a folder before choosing to save it" });
    if (parsed.data.persistDestination && !deps.setBackupDirectory)
      return reply.code(501).send({
        error: "This installation cannot remember a backup folder; use a one-time folder or the configured folder",
      });
    purgeReviews();
    const selected = parsed.data.destinationReviewId ? reviews.get(parsed.data.destinationReviewId) : undefined;
    if (parsed.data.destinationReviewId && !selected)
      return reply
        .code(409)
        .send({ error: "Backup folder review is missing, expired or already used; review it again" });
    if (parsed.data.destinationReviewId) reviews.delete(parsed.data.destinationReviewId);
    const startedAt = deps.now().toISOString();
    const fileName = `mtg-tool-${startedAt.replaceAll(":", "-")}-${randomUUID().slice(0, 8)}${deps.maintenanceStore ? ".bundle" : ".sqlite"}`;
    const destinationDirectory = selected?.review.directory ?? configuredBackupDirectory();
    let managedContext: ManagedBackupRunContext | undefined;
    // Claim the single backup slot before the first await so a concurrent
    // enroll/unenroll or second start sees a running job while the enrolled
    // context is resolved.
    const { releaseStart } = claimBackupSlot();
    if (!selected && deps.managedBackupEnrollment) {
      if (await isFolderMissing(destinationDirectory)) {
        deps.backup.task = undefined;
        releaseStart();
        return reply.code(409).send({
          error: `The backup folder ${destinationDirectory} is missing. Nothing was written; put the folder back or use another folder.`,
        });
      }
      // The same resolver as status and the automatic start; a one-time
      // reviewed folder remains untouched and never reaches this branch.
      const resolution = await resolveBackupContext(destinationDirectory);
      if (resolution?.state === "refused" || resolution?.state === "unreadable") {
        deps.backup.task = undefined;
        releaseStart();
        return reply.code(409).send({ error: resolution.reason });
      }
      if (resolution?.state === "resolved") managedContext = resolution.context;
    }
    queueBackup({
      startedAt,
      fileName,
      destinationDirectory,
      review: selected?.review,
      managedContext,
      persistDestination: parsed.data.persistDestination === true,
      activeCatalog: deps.catalog,
      releaseStart,
    });
    return reply.code(202).send(statusResponse());
  });
  return { startAutomaticBackup };
}
