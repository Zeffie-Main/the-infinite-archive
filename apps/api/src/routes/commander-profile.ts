import {
  activateCommanderProfile,
  catalogReviewBinding,
  type CatalogReadStore,
  type CatalogReviewBinding,
  CatalogUserWriteError,
  type CatalogUserWritePlan,
  type CatalogWriteStore,
  CommanderProfileSetupError,
  type CommanderRulesProfileArtifact,
  type CommanderProfileSetupStatus as CoreCommanderProfileSetupStatus,
  type CommanderScryfallProfilePrevious,
  type CommanderScryfallProfileResult,
  type CommanderScryfallProfileSource,
  commanderRulesProfileArtifactSchema,
  type DatabaseConnection,
  hashCommanderRulesProfileArtifact,
  type InstalledCommanderRulesProfile,
  prepareCommanderProfileAdvanceUserWrite,
  readActiveCommanderRulesProfileArtifact,
  readCommanderProfileSetupStatus,
  readCommanderScryfallOracleIdentities,
  readCommanderScryfallProfile,
  readCommanderScryfallProfileSource,
  reconcileCommanderProfileActivation,
  reviewCommanderProfileAdvance,
} from "@mtg-tool/data";
import {
  type CommanderProfileActivationOutcome,
  type CommanderProfileActivationStatus,
  type CommanderProfileCandidateSummary,
  type CommanderProfileInstalledSummary,
  type CommanderProfilePendingEdition,
  type CommanderProfileSetupStatus,
  commanderProfileAdvanceBodySchema,
  commanderProfileAdvanceResponseSchema,
  commanderProfileCheckRequestSchema,
  commanderProfileCheckResponseSchema,
  commanderProfileSetupStatusSchema,
  commanderProfileStatusQuerySchema,
  snapshotIdSchema,
} from "@mtg-tool/shared";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { isStorageFullError, STORAGE_FULL_RESPONSE } from "./shared.js";

export interface CommanderProfileDeps {
  catalog: DatabaseConnection | undefined;
  catalogForRequest?: (request: FastifyRequest) => DatabaseConnection | undefined;
  catalogReviewForRequest?: (request: FastifyRequest) => CatalogReviewBinding | undefined;
  applyCatalogUserWrite?: <T>(request: FastifyRequest, review: unknown, plan: CatalogUserWritePlan<T>) => Promise<T>;
  /** The verified split stores used by the automatic and explicit activation check. */
  readStore?: CatalogReadStore;
  writeStore?: CatalogWriteStore;
  /**
   * Trusted server candidate. The route never accepts an artifact, path, or
   * arbitrary source pin from the caller.
   */
  artifact: unknown;
  /** The bundled Modern rules, installed beside the Commander profile and never reported as it. */
  modernArtifact?: CommanderRulesProfileArtifact;
  /** Directory holding the app's deck-kit card file (`cards.json` and `meta.json`). */
  deckKitCardDataDir?: string;
  /** Test seam; the default hashes and reads the app's card file. */
  scryfallProfile?: (input: {
    previous: CommanderScryfallProfilePrevious | null;
    source: CommanderScryfallProfileSource | undefined;
    conditionalRestrictions: CommanderRulesProfileArtifact["conditionalRestrictions"];
  }) => Promise<CommanderScryfallProfileResult | undefined>;
  now: () => Date;
  otherMaintenanceRunning?: () => boolean;
}

export interface CommanderProfileRuntime {
  /** One bounded startup attempt; never blocks server start. */
  checkOnOpen(): Promise<void>;
  /** The same check after a card-data refresh, whose own maintenance guard is still set. */
  checkAfterCardDataRefresh(): Promise<void>;
  checkAfterCatalogActivation(): Promise<void>;
  stop(): void;
  idle(): Promise<void>;
}

const evaluatorVersion = "commander-legality-v1";
type ActivationResult = Awaited<ReturnType<typeof activateCommanderProfile>>;
type ActivationCandidate = {
  artifact: CommanderRulesProfileArtifact;
  catalogSourceSnapshotId: string;
  factsSourceSnapshotId: string | null;
  evaluatorVersion: string;
};
type ActivationRun = { readonly ok: true } | { readonly ok: false; readonly error: unknown };
type LastActivation = {
  outcome: CommanderProfileActivationOutcome;
  reason: string | null;
  checkedAt: string;
  pending: CommanderProfilePendingEdition | null;
};

function parseTrustedCandidate(
  input: unknown,
):
  | { readonly artifact: CommanderRulesProfileArtifact; readonly summary: CommanderProfileCandidateSummary }
  | undefined {
  const parsed = commanderRulesProfileArtifactSchema.safeParse(input);
  if (!parsed.success) return undefined;
  const artifact = parsed.data;
  const artifactSha256 = hashCommanderRulesProfileArtifact(artifact);
  return {
    artifact,
    summary: {
      profileId: artifact.profileId,
      effectiveDate: artifact.effectiveDate,
      artifactSha256,
      sources: artifact.sources,
      bannedCardCount: artifact.bannedEnglishNames.length,
      conditionalRestrictionCount: artifact.conditionalRestrictions.length,
    },
  };
}

function toInstalledSummary(installed: InstalledCommanderRulesProfile): CommanderProfileInstalledSummary {
  return {
    profileId: installed.profile.profileId,
    effectiveDate: installed.profile.effectiveDate,
    artifactSha256: installed.artifactSha256,
    sources: installed.profile.sources,
    bannedCardCount: installed.bannedCards.length,
    conditionalRestrictionCount: installed.conditionalRestrictions.length,
    catalogSourceSnapshotId: installed.catalogSourceSnapshotId,
    factsSourceSnapshotId: installed.factsSourceSnapshotId ?? null,
    installedAt: installed.installedAt,
  };
}

function activationOutcome(result: ActivationResult): {
  outcome: CommanderProfileActivationOutcome;
  reason: string | null;
  pending: CommanderProfilePendingEdition | null;
} {
  switch (result.decision) {
    case "applied":
    case "already-applied":
    case "not-applied":
    case "no-op":
    case "older":
      return { outcome: result.decision, reason: null, pending: null };
    case "install":
      return { outcome: "install", reason: null, pending: null };
    case "pending":
      return {
        outcome: "pending",
        reason: null,
        pending: { profileId: result.editionId, effectiveDate: result.effectiveDate },
      };
    case "ambiguous":
      return { outcome: "ambiguous", reason: "ambiguous-candidates", pending: null };
    case "clock-invalid":
      return { outcome: "clock-invalid", reason: result.reason, pending: null };
    case "refuse":
      return { outcome: "refuse", reason: result.reason, pending: null };
  }
}

function activationReason(error: unknown): string {
  if (error instanceof CommanderProfileSetupError) return error.code;
  if (error instanceof CatalogUserWriteError) return "activation-write-refused";
  return "activation-failed";
}

function publicStatus(
  coreStatus: CoreCommanderProfileSetupStatus,
  candidate: CommanderProfileCandidateSummary | null,
  binding: CatalogReviewBinding,
  today: string,
  last: LastActivation | null,
): CommanderProfileSetupStatus {
  const pending: CommanderProfilePendingEdition | null =
    last?.pending ??
    (candidate !== null && candidate.effectiveDate > today
      ? { profileId: candidate.profileId, effectiveDate: candidate.effectiveDate }
      : null);
  const installed = coreStatus.installed;
  const currentFacts = coreStatus.factsSourceSnapshotId;
  const activation: CommanderProfileActivationStatus = {
    outcome: last?.outcome ?? "not-checked",
    reason: last ? last.reason : coreStatus.state === "unavailable" ? (coreStatus.reason ?? null) : null,
    lastCheckedAt: last?.checkedAt ?? null,
    pending,
    // An installed profile follows card data when either pin moved. The route
    // advances only after its own read-only review resolves the new pins.
    advanceAvailable:
      installed !== null &&
      coreStatus.reason !== "facts-unavailable" &&
      (installed.catalogSourceSnapshotId !== binding.sourceSnapshotId ||
        (installed.factsSourceSnapshotId ?? null) !== currentFacts),
  };

  if (coreStatus.state === "unavailable" && coreStatus.reason === "schema-unavailable") {
    return {
      state: "unavailable",
      reason: "profile-storage-unavailable",
      active: null,
      candidate,
      setup: {
        state: "unavailable",
        reason: "profile-storage-unavailable",
      },
      activation,
    };
  }

  const active = coreStatus.installed ? toInstalledSummary(coreStatus.installed) : null;

  const setup =
    active !== null
      ? { state: "unavailable" as const, reason: "profile-already-installed" }
      : candidate === null
        ? { state: "unavailable" as const, reason: "profile-candidate-unavailable" }
        : !coreStatus.ready
          ? {
              state: "unavailable" as const,
              reason: coreStatus.reason ?? "profile-facts-unavailable",
            }
          : { state: "ready" as const };

  return {
    state: "available",
    active,
    candidate,
    setup,
    activation,
  };
}

function sendCommanderProfileError(reply: FastifyReply, error: unknown) {
  if (isStorageFullError(error)) return reply.code(507).send(STORAGE_FULL_RESPONSE);
  if (error instanceof CommanderProfileSetupError) {
    return reply.code(error.status).send({ error: error.message, code: error.code });
  }
  if (error instanceof CatalogUserWriteError) {
    return reply.code(error.status).send({ error: error.message });
  }
  return reply.code(500).send({ error: "Commander profile operation failed" });
}

export function registerCommanderProfileRoutes(
  app: FastifyInstance,
  deps: CommanderProfileDeps,
): CommanderProfileRuntime {
  let closed = false;
  let last: LastActivation | null = null;
  // One serial slot covers activation and advance, so two activations can never
  // interleave their intent and commit writes. Other user writes stay guarded by
  // the core writer's own review and transaction checks.
  let chain: Promise<unknown> = Promise.resolve();
  let autoTask: Promise<void> | undefined;
  const exclusive = <T>(work: () => Promise<T>): Promise<T> => {
    const next = chain.then(work, work);
    chain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };
  const checkedAt = () => deps.now().toISOString();
  const record = (
    outcome: CommanderProfileActivationOutcome,
    reason: string | null,
    pending: CommanderProfilePendingEdition | null,
  ) => {
    last = { outcome, reason, checkedAt: checkedAt(), pending };
  };
  const recordFailure = (reason: string) => record("failed", reason, null);
  const recordRefusal = (reason: string) => record("refuse", reason, null);
  const stores = () =>
    deps.readStore && deps.writeStore ? { reader: deps.readStore, writer: deps.writeStore } : undefined;

  type CurrentPins = {
    readonly ok: true;
    readonly catalogSourceSnapshotId: string;
    readonly factsSourceSnapshotId: string | null;
    readonly activeArtifact: CommanderRulesProfileArtifact | undefined;
    readonly scryfallSource: CommanderScryfallProfileSource | undefined;
    readonly oracleIdentities: readonly { oracleId: string; name: string }[] | undefined;
  };
  type PinsResult = CurrentPins | { readonly ok: false; readonly reason: string };

  async function runActivation(candidates: readonly ActivationCandidate[]): Promise<ActivationRun> {
    const activationStores = stores();
    if (!activationStores) {
      recordRefusal("catalog-unavailable");
      return { ok: false, error: new CommanderProfileSetupError("Catalog unavailable", "catalog-unavailable", 503) };
    }
    try {
      const result = await activateCommanderProfile(activationStores, candidates, { clock: deps.now });
      const mapped = activationOutcome(result);
      record(mapped.outcome, mapped.reason, mapped.pending);
      return { ok: true };
    } catch (error) {
      recordFailure(activationReason(error));
      return { ok: false, error };
    }
  }

  async function readCurrentPins(readCardFile: boolean): Promise<PinsResult> {
    const activationStores = stores();
    if (!activationStores) return { ok: false, reason: "catalog-unavailable" };
    let lease: Awaited<ReturnType<CatalogReadStore["acquire"]>>;
    try {
      lease = await activationStores.reader.acquire();
    } catch {
      return { ok: false, reason: "catalog-unavailable" };
    }
    try {
      const binding = catalogReviewBinding(lease);
      const coreStatus = readCommanderProfileSetupStatus(lease.connection, {
        artifact: deps.artifact,
        catalogSourceSnapshotId: snapshotIdSchema.parse(binding.sourceSnapshotId),
      });
      if (coreStatus.reason === "schema-unavailable" || coreStatus.reason === "facts-unavailable")
        return { ok: false, reason: coreStatus.reason };
      const scryfallSource =
        readCardFile && deps.deckKitCardDataDir
          ? await readCommanderScryfallProfileSource(deps.deckKitCardDataDir)
          : undefined;
      return {
        ok: true,
        catalogSourceSnapshotId: binding.sourceSnapshotId,
        factsSourceSnapshotId: coreStatus.factsSourceSnapshotId,
        activeArtifact: readActiveCommanderRulesProfileArtifact(lease.connection),
        scryfallSource,
        oracleIdentities: scryfallSource ? readCommanderScryfallOracleIdentities(lease.connection) : undefined,
      };
    } catch (error) {
      return { ok: false, reason: activationReason(error) };
    } finally {
      lease.release();
    }
  }

  async function deriveScryfallProfile(
    pins: CurrentPins,
    conditionalRestrictions: CommanderRulesProfileArtifact["conditionalRestrictions"] | undefined,
  ): Promise<CommanderScryfallProfileResult | undefined> {
    const previous: CommanderScryfallProfilePrevious | null =
      pins.activeArtifact?.sources.some((source) => source.kind === "scryfall-oracle-cards") === true
        ? {
            bannedEnglishNames: pins.activeArtifact.bannedEnglishNames,
            gameChangerEnglishNames: pins.activeArtifact.gameChangerEnglishNames,
            conditionalRestrictions: pins.activeArtifact.conditionalRestrictions,
          }
        : null;
    if (!deps.scryfallProfile && !pins.scryfallSource) return undefined;
    // Scryfall legalities cannot express a companion-only ban, so the reviewed
    // Wizards restrictions must be present before a candidate can be derived.
    if (!conditionalRestrictions) return { state: "failed", reason: "conditional-restrictions-unavailable" };
    if (deps.scryfallProfile)
      return deps.scryfallProfile({ previous, source: pins.scryfallSource, conditionalRestrictions });
    if (!pins.scryfallSource) return undefined;
    // The active profile already pins this exact bulk file and reviewed restrictions.
    if (
      previous &&
      pins.activeArtifact?.sources.length === 1 &&
      pins.activeArtifact.sources[0]?.kind === "scryfall-oracle-cards" &&
      pins.activeArtifact.sources[0].contentSha256 === pins.scryfallSource.contentSha256 &&
      JSON.stringify(previous.conditionalRestrictions) === JSON.stringify(conditionalRestrictions)
    ) {
      return { state: "unchanged" };
    }
    return readCommanderScryfallProfile({
      source: pins.scryfallSource,
      previous,
      conditionalRestrictions,
      ...(pins.oracleIdentities === undefined ? {} : { oracleIdentities: pins.oracleIdentities }),
    });
  }

  async function runCheck(ignoreMaintenance: boolean, readCardFile: boolean): Promise<ActivationRun> {
    const refuse = (reason: string): ActivationRun => {
      recordRefusal(reason);
      return { ok: false, error: new CommanderProfileSetupError("Check unavailable", reason, 503) };
    };
    if (closed) return refuse("catalog-unavailable");
    if (!ignoreMaintenance && deps.otherMaintenanceRunning?.()) return refuse("maintenance-running");
    const pins = await readCurrentPins(readCardFile);
    if (closed) return refuse("catalog-unavailable");
    if (!pins.ok) return refuse(pins.reason);

    const bundled = parseTrustedCandidate(deps.artifact);
    let scryfall: CommanderScryfallProfileResult | undefined;
    try {
      scryfall = await deriveScryfallProfile(pins, bundled?.artifact.conditionalRestrictions);
    } catch {
      if (closed) return refuse("catalog-unavailable");
      scryfall = { state: "failed", reason: "archive-invalid" };
    }
    if (closed) return refuse("catalog-unavailable");
    const candidates: ActivationCandidate[] = [];
    if (scryfall?.state === "candidate") {
      candidates.push({
        artifact: scryfall.artifact,
        catalogSourceSnapshotId: pins.catalogSourceSnapshotId,
        factsSourceSnapshotId: pins.factsSourceSnapshotId,
        evaluatorVersion,
      });
    }
    if (bundled) {
      candidates.push({
        artifact: bundled.artifact,
        catalogSourceSnapshotId: pins.catalogSourceSnapshotId,
        factsSourceSnapshotId: pins.factsSourceSnapshotId,
        evaluatorVersion,
      });
    }
    return exclusive(async () => {
      if (closed) return { ok: true };
      const activationStores = stores();
      if (!activationStores) return refuse("catalog-unavailable");
      try {
        // Reconcile a prior attempt before deciding anything new, including a no-op.
        await reconcileCommanderProfileActivation(activationStores);
      } catch (error) {
        recordFailure(activationReason(error));
        return { ok: false, error };
      }
      // An unchanged Scryfall set is a no-op; a bad input never moves the last good profile.
      if (scryfall?.state === "unchanged") {
        record("no-op", null, null);
        return { ok: true };
      }
      if (scryfall?.state === "failed" && pins.activeArtifact) {
        recordFailure(`scryfall-${scryfall.reason}`);
        return { ok: true };
      }
      if (candidates.length === 0) {
        return scryfall?.state === "failed" ? refuse(`scryfall-${scryfall.reason}`) : refuse("candidate-unavailable");
      }
      return runActivation(candidates);
    });
  }

  /** Installs or moves the Modern profile after every Commander check; it never changes the Commander status. */
  async function checkModern(ignoreMaintenance: boolean): Promise<void> {
    const artifact = deps.modernArtifact;
    if (!artifact) return;
    await exclusive(async () => {
      const activationStores = stores();
      if (closed || !activationStores || (!ignoreMaintenance && deps.otherMaintenanceRunning?.())) return;
      const pins = await readCurrentPins(false);
      if (closed || !pins.ok) return;
      const { catalogSourceSnapshotId, factsSourceSnapshotId } = pins;
      const result = await activateCommanderProfile(
        activationStores,
        [{ artifact, catalogSourceSnapshotId, factsSourceSnapshotId, evaluatorVersion }],
        { clock: deps.now, format: artifact.format },
      );
      const { reason } = activationOutcome(result);
      if (reason) console.warn("Automatic Modern rules check:", reason);
    }).catch((error: unknown) => console.warn("Automatic Modern rules check:", activationReason(error)));
  }

  function prepareAdvance(
    catalog: DatabaseConnection,
    catalogSourceSnapshotId: string,
    factsSourceSnapshotId: string | null,
    artifact: CommanderRulesProfileArtifact,
    expectedProfileHead: { profileId: string; updatedAt: string },
  ) {
    const review = reviewCommanderProfileAdvance(catalog, {
      artifact,
      catalogSourceSnapshotId,
      factsSourceSnapshotId,
      expectedProfileHead,
    });
    return prepareCommanderProfileAdvanceUserWrite(catalog, {
      artifact: review.artifact,
      catalogSourceSnapshotId: review.catalogSourceSnapshotId,
      factsSourceSnapshotId: review.factsSourceSnapshotId,
      expectedProfileHead: review.expectedProfileHead,
      artifactSha256: review.artifactSha256,
      fingerprint: review.fingerprint,
      installedAt: deps.now().toISOString(),
    });
  }

  async function advanceCurrentProfile(): Promise<void> {
    await exclusive(async () => {
      const activationStores = stores();
      if (closed || !activationStores) return;
      const lease = await activationStores.reader.acquire();
      try {
        const binding = catalogReviewBinding(lease);
        const catalog = lease.connection;
        const coreStatus = readCommanderProfileSetupStatus(catalog, {
          artifact: deps.artifact,
          catalogSourceSnapshotId: snapshotIdSchema.parse(binding.sourceSnapshotId),
        });
        const installed = coreStatus.installed;
        const factsSourceSnapshotId = coreStatus.factsSourceSnapshotId;
        // A store without separate Commander facts pins the catalog alone, so only unreadable facts stop here.
        if (
          !installed ||
          coreStatus.reason === "facts-unavailable" ||
          (installed.catalogSourceSnapshotId === binding.sourceSnapshotId &&
            (installed.factsSourceSnapshotId ?? null) === factsSourceSnapshotId)
        )
          return;
        const artifact = readActiveCommanderRulesProfileArtifact(catalog);
        if (!artifact)
          throw new CommanderProfileSetupError("Profile source unavailable", "profile-candidate-unavailable", 503);
        const plan = prepareAdvance(catalog, binding.sourceSnapshotId, factsSourceSnapshotId, artifact, {
          profileId: installed.profile.profileId,
          updatedAt: installed.installedAt,
        });
        await activationStores.writer.apply(lease, plan);
        record("applied", null, null);
      } finally {
        lease.release();
      }
    });
  }

  async function automaticCheck(ignoreMaintenance: boolean, readCardFile: boolean): Promise<void> {
    if (closed || !stores()) return;
    const previous = last;
    autoTask = runCheck(ignoreMaintenance, readCardFile)
      .then(async (result) => {
        if (result.ok && !(last !== previous && last?.reason)) await advanceCurrentProfile();
        if (last !== previous && last?.reason) console.warn("Automatic Commander rules check:", last.reason);
      })
      .catch((error: unknown) => {
        const reason = activationReason(error);
        recordFailure(reason);
        console.warn("Automatic Commander rules check:", reason);
      })
      .then(() => checkModern(ignoreMaintenance));
    await autoTask;
  }
  const checkOnOpen = () => automaticCheck(false, false);
  const checkAfterCardDataRefresh = () => automaticCheck(true, true);
  const checkAfterCatalogActivation = () => automaticCheck(true, false);
  const stop = () => {
    closed = true;
  };
  const idle = () => Promise.allSettled([chain, autoTask]).then(() => undefined);

  app.get("/api/commander-profile/status", { config: { splitStore: "read" } }, async (request, reply) => {
    if (!commanderProfileStatusQuerySchema.safeParse(request.query).success) {
      return reply.code(400).send({ error: "Invalid Commander profile status query" });
    }

    const catalog = deps.catalogForRequest ? deps.catalogForRequest(request) : deps.catalog;
    if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
    const binding = deps.catalogReviewForRequest?.(request);
    if (!binding)
      return reply
        .code(503)
        .send({ error: "Catalog review binding is unavailable", code: "catalog-review-unavailable" });

    try {
      const coreStatus = readCommanderProfileSetupStatus(catalog, {
        artifact: deps.artifact,
        catalogSourceSnapshotId: snapshotIdSchema.parse(binding.sourceSnapshotId),
      });
      const candidate = parseTrustedCandidate(deps.artifact);
      return commanderProfileSetupStatusSchema.parse(
        publicStatus(coreStatus, candidate?.summary ?? null, binding, deps.now().toISOString().slice(0, 10), last),
      );
    } catch (error) {
      return sendCommanderProfileError(reply, error);
    }
  });

  app.post("/api/commander-profile/check", { config: { splitStore: "write" } }, async (request, reply) => {
    if (!commanderProfileCheckRequestSchema.safeParse(request.body).success) {
      return reply.code(400).send({ error: "Invalid Commander profile check body" });
    }
    if (deps.otherMaintenanceRunning?.()) {
      recordRefusal("maintenance-running");
      return reply.code(409).send({ error: "Another maintenance task is running", code: "maintenance-running" });
    }
    const catalog = deps.catalogForRequest ? deps.catalogForRequest(request) : deps.catalog;
    if (!catalog) {
      recordRefusal("catalog-unavailable");
      return reply.code(503).send({ error: "Catalog unavailable", code: "catalog-unavailable" });
    }
    const binding = deps.catalogReviewForRequest?.(request);
    if (!binding) {
      recordRefusal("catalog-review-unavailable");
      return reply
        .code(503)
        .send({ error: "Catalog review binding is unavailable", code: "catalog-review-unavailable" });
    }
    if (!stores()) {
      recordRefusal("catalog-unavailable");
      return reply
        .code(503)
        .send({ error: "Commander profile activation stores are unavailable", code: "catalog-unavailable" });
    }
    const run = await runCheck(false, true);
    await checkModern(false);
    if (!run.ok) return sendCommanderProfileError(reply, run.error);
    const current: LastActivation = last ?? {
      outcome: "not-checked",
      reason: null,
      checkedAt: checkedAt(),
      pending: null,
    };
    return commanderProfileCheckResponseSchema.parse({
      state: "checked" as const,
      outcome: current.outcome,
      reason: current.reason,
      lastCheckedAt: current.checkedAt,
      pending: current.pending,
    });
  });

  app.post("/api/commander-profile/advance", { config: { splitStore: "write" } }, async (request, reply) => {
    if (deps.otherMaintenanceRunning?.()) {
      return reply.code(409).send({ error: "Another maintenance task is running", code: "maintenance-running" });
    }
    const catalog = deps.catalogForRequest ? deps.catalogForRequest(request) : deps.catalog;
    if (!catalog) return reply.code(503).send({ error: "Catalog unavailable" });
    const writer = deps.applyCatalogUserWrite;
    if (!writer) {
      return reply.code(503).send({
        error: "Commander profile advance requires a guarded catalog writer",
        code: "catalog-writer-unavailable",
      });
    }
    const binding = deps.catalogReviewForRequest?.(request);
    if (!binding) {
      return reply.code(503).send({
        error: "Catalog review binding is unavailable",
        code: "catalog-review-unavailable",
      });
    }
    const parsed = commanderProfileAdvanceBodySchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Invalid Commander profile advance body" });
    const candidate = parseTrustedCandidate(deps.artifact);
    if (!candidate) {
      return reply.code(503).send({
        error: "Commander profile candidate is unavailable",
        code: "profile-candidate-unavailable",
      });
    }

    try {
      return await exclusive(async () => {
        const coreStatus = readCommanderProfileSetupStatus(catalog, {
          artifact: candidate.artifact,
          catalogSourceSnapshotId: binding.sourceSnapshotId,
        });
        if (!coreStatus.installed)
          throw new CommanderProfileSetupError(
            "No Commander profile is selected to advance.",
            "no-active-profile",
            409,
          );
        const factsSourceSnapshotId = coreStatus.factsSourceSnapshotId;
        if (coreStatus.reason === "facts-unavailable")
          throw new CommanderProfileSetupError("Commander facts are unavailable.", "facts-unavailable", 503);
        const plan = prepareAdvance(
          catalog,
          binding.sourceSnapshotId,
          factsSourceSnapshotId,
          candidate.artifact,
          parsed.data.expectedProfileHead,
        );
        const installed = await writer(request, binding, plan);
        return commanderProfileAdvanceResponseSchema.parse({
          state: "advanced" as const,
          active: toInstalledSummary(installed),
        });
      });
    } catch (error) {
      return sendCommanderProfileError(reply, error);
    }
  });

  return {
    checkOnOpen,
    checkAfterCardDataRefresh,
    checkAfterCatalogActivation,
    stop,
    idle,
  } satisfies CommanderProfileRuntime;
}
