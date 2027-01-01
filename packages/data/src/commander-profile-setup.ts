import { createHash, randomUUID } from "node:crypto";
import { dateSchema, rulesFormatSchema, sha256Schema, snapshotIdSchema, timestampSchema } from "@mtg-tool/shared";
import { z } from "zod";
import type { CatalogReadLease, CatalogReadStore } from "./catalog-read-store.js";
import { hasCommanderProfileActivationStorage } from "./catalog-reference-control.js";
import {
  type CatalogUserWritePlan,
  type CatalogWriteStore,
  prepareRulesProfileUserWrite,
} from "./catalog-user-writes.js";
import { activeCommanderFactsRow, independentCommanderFactsSnapshot } from "./commander-facts-store.js";
import {
  type CommanderProfileActivationCandidate,
  type CommanderProfileActivationDecision,
  decideCommanderProfileActivation,
  prepareCommanderProfileActivationEdition,
} from "./commander-profile-activation.js";
import {
  type CommanderRulesProfileArtifact,
  commanderRulesFormat,
  commanderRulesProfileArtifactRules,
  commanderRulesProfileArtifactSchema,
  getActiveCommanderRulesProfile,
  hashCommanderRulesContent,
  hashCommanderRulesProfileArtifact,
  type InstalledCommanderRulesProfile,
  prepareCommanderRulesProfileInstallation,
  withoutVersion1Rules,
} from "./commander-rules-profile-store.js";
import type { DatabaseConnection } from "./database.js";

export class CommanderProfileSetupError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly status: 400 | 409 | 422 | 500 | 503,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "CommanderProfileSetupError";
  }
}
const headSchema = z.strictObject({ profileId: z.string().min(1).max(100), updatedAt: z.string().min(1).max(256) });
const statusInputSchema = z.strictObject({
  artifact: z.unknown(),
  format: rulesFormatSchema.default(commanderRulesFormat),
  catalogSourceSnapshotId: snapshotIdSchema,
});
const reviewInputSchema = statusInputSchema.extend({ factsSourceSnapshotId: snapshotIdSchema.nullable() });
const applyInputSchema = reviewInputSchema.extend({
  artifactSha256: sha256Schema,
  fingerprint: sha256Schema,
  expectedProfileHead: headSchema.nullable(),
  installedAt: timestampSchema.optional(),
});
export type CommanderProfileSetupProfileHead = z.infer<typeof headSchema>;
export interface CommanderProfileSetupReview {
  fingerprint: string;
  artifactSha256: string;
  profileId: string;
  effectiveDate: string;
  catalogSourceSnapshotId: string;
  factsSourceSnapshotId: string | null;
  expectedProfileHead: CommanderProfileSetupProfileHead | null;
  artifact: CommanderRulesProfileArtifact;
  installed: InstalledCommanderRulesProfile;
}
export interface CommanderProfileSetupStatus {
  state: "available" | "unavailable";
  reason?: string;
  ready: boolean;
  installed: InstalledCommanderRulesProfile | null;
  expectedProfileHead: CommanderProfileSetupProfileHead | null;
  catalogSourceSnapshotId: string;
  factsSourceSnapshotId: string | null;
  artifactSha256: string | null;
  profileId: string | null;
  effectiveDate: string | null;
}
function freeze<T>(value: T): T {
  if (value && (typeof value === "object" || typeof value === "function") && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}
function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success)
    throw new CommanderProfileSetupError("Commander profile setup input is malformed.", "malformed-input", 400, {
      cause: result.error,
    });
  return result.data;
}
/** An artifact of another format is as malformed here as one that does not parse. */
function parseArtifact(input: unknown, format: string): CommanderRulesProfileArtifact {
  return parse(
    commanderRulesProfileArtifactSchema.refine((artifact) => artifact.format === format, `Expected ${format} rules`),
    input,
  );
}
function readHead(connection: DatabaseConnection, format: string): CommanderProfileSetupProfileHead | null {
  const row = connection.sqlite
    .prepare("SELECT profile_id, updated_at FROM commander_rules_profile_heads WHERE format=?")
    .get(format) as { profile_id: unknown; updated_at: unknown } | undefined;
  if (!row) return null;
  const result = headSchema.safeParse({ profileId: row.profile_id, updatedAt: row.updated_at });
  if (!result.success)
    throw new CommanderProfileSetupError(
      "Stored Commander profile head is malformed.",
      "malformed-stored-profile",
      500,
      { cause: result.error },
    );
  return result.data;
}
function readActive(
  connection: DatabaseConnection,
  head: CommanderProfileSetupProfileHead | null,
  format: string,
): InstalledCommanderRulesProfile | null {
  if (!head) return null;
  try {
    const row = connection.sqlite
      .prepare("SELECT * FROM commander_rules_profiles WHERE profile_id=?")
      .get(head.profileId) as
      | {
          profile_id: string;
          schema_version: number;
          format: string;
          effective_date: string;
          artifact_sha256: string;
          catalog_source_snapshot_id: string;
          source_artifact_json: string;
          installed_at: string;
        }
      | undefined;
    if (!row) throw new Error("Head references a missing profile.");
    const installed = getActiveCommanderRulesProfile(connection, format);
    if (!installed) throw new Error("Head references a missing profile.");
    const artifact = commanderRulesProfileArtifactSchema.parse(JSON.parse(row.source_artifact_json));
    if (
      row.schema_version !== 1 ||
      row.format !== installed.profile.format ||
      row.profile_id !== installed.profile.profileId ||
      row.effective_date !== installed.profile.effectiveDate ||
      row.artifact_sha256 !== installed.artifactSha256 ||
      row.catalog_source_snapshot_id !== installed.catalogSourceSnapshotId ||
      row.installed_at !== installed.installedAt ||
      artifact.profileId !== row.profile_id ||
      artifact.effectiveDate !== installed.profile.effectiveDate ||
      artifact.updatePolicy !== installed.profile.updatePolicy ||
      JSON.stringify(artifact.sources) !== JSON.stringify(installed.profile.sources) ||
      JSON.stringify(artifact.bannedEnglishNames) !==
        JSON.stringify(installed.bannedCards.map((card) => card.englishName)) ||
      JSON.stringify(artifact.conditionalRestrictions) !==
        JSON.stringify(
          installed.conditionalRestrictions.map(({ englishName, restriction }) => ({ englishName, restriction })),
        ) ||
      Object.entries(commanderRulesProfileArtifactRules(artifact)).some(
        ([key, rule]) =>
          JSON.stringify(rule) !== JSON.stringify(installed.profile[key as keyof typeof installed.profile]),
      ) ||
      hashCommanderRulesProfileArtifact(artifact) !== installed.artifactSha256
    ) {
      throw new Error("Stored profile metadata and payload disagree.");
    }
    return installed;
  } catch (cause) {
    throw new CommanderProfileSetupError("Stored Commander profile is malformed.", "malformed-stored-profile", 500, {
      cause,
    });
  }
}
function hasProfileSchema(connection: DatabaseConnection): boolean {
  const count = connection.sqlite
    .prepare(
      "SELECT count(*) FROM sqlite_master WHERE type='table' AND name IN ('commander_rules_profiles','commander_rules_profile_heads')",
    )
    .pluck()
    .get();
  if (count === 1)
    throw new CommanderProfileSetupError(
      "Stored Commander profile schema is incomplete.",
      "malformed-stored-profile",
      500,
    );
  return count === 2;
}
function factsId(connection: DatabaseConnection): string | null {
  if (!activeCommanderFactsRow(connection)) return null;
  const facts = independentCommanderFactsSnapshot(connection);
  if (facts.state !== "available")
    throw new CommanderProfileSetupError("Active Commander facts are unavailable.", "facts-unavailable", 503);
  return facts.snapshotId;
}
function requireInitial(connection: DatabaseConnection, profileId: string, format: string): void {
  if (!hasProfileSchema(connection))
    throw new CommanderProfileSetupError("Commander profile storage is unavailable.", "schema-unavailable", 503);
  const head = readHead(connection, format);
  readActive(connection, head, format);
  if (head)
    throw new CommanderProfileSetupError("A Commander profile is already selected.", "active-profile-head", 409);
  if (connection.sqlite.prepare("SELECT 1 FROM commander_rules_profiles WHERE profile_id=?").get(profileId)) {
    throw new CommanderProfileSetupError("The candidate profile ID already exists.", "candidate-id-collision", 409);
  }
}
function fingerprint(review: Omit<CommanderProfileSetupReview, "fingerprint" | "artifact" | "installed">): string {
  return createHash("sha256")
    .update(JSON.stringify({ version: 1, ...review }))
    .digest("hex");
}
/** Metadata status only: exact name resolution is established by the explicit review. */
export function readCommanderProfileSetupStatus(
  catalog: DatabaseConnection,
  input: unknown,
): CommanderProfileSetupStatus {
  const data = parse(statusInputSchema, input);
  if (!hasProfileSchema(catalog))
    return freeze({
      state: "unavailable",
      reason: "schema-unavailable",
      ready: false,
      installed: null,
      expectedProfileHead: null,
      catalogSourceSnapshotId: data.catalogSourceSnapshotId,
      factsSourceSnapshotId: null,
      artifactSha256: null,
      profileId: null,
      effectiveDate: null,
    });
  const expectedProfileHead = readHead(catalog, data.format);
  const installed = readActive(catalog, expectedProfileHead, data.format);
  const base: CommanderProfileSetupStatus = {
    state: "unavailable",
    ready: false,
    installed,
    expectedProfileHead,
    catalogSourceSnapshotId: data.catalogSourceSnapshotId,
    factsSourceSnapshotId: null,
    artifactSha256: null,
    profileId: null,
    effectiveDate: null,
  };
  try {
    base.factsSourceSnapshotId = factsId(catalog);
  } catch (error) {
    if (!(error instanceof CommanderProfileSetupError)) throw error;
    return freeze({ ...base, reason: error.code });
  }
  if (data.artifact === undefined) return freeze({ ...base, reason: "candidate-unavailable" });
  const candidate = commanderRulesProfileArtifactSchema.safeParse(data.artifact);
  if (!candidate.success || candidate.data.format !== data.format)
    return freeze({ ...base, reason: "candidate-invalid" });
  const artifact = candidate.data;
  const collision = !!catalog.sqlite
    .prepare("SELECT 1 FROM commander_rules_profiles WHERE profile_id=?")
    .get(artifact.profileId);
  return freeze({
    ...base,
    state: "available",
    ready: !expectedProfileHead && !collision,
    ...(expectedProfileHead
      ? { reason: "active-profile-head" }
      : collision
        ? { reason: "candidate-id-collision" }
        : {}),
    artifactSha256: hashCommanderRulesProfileArtifact(artifact),
    profileId: artifact.profileId,
    effectiveDate: artifact.effectiveDate,
  });
}
/** Readonly, initial-install-only resolution against explicit reviewed source pins. */
export function reviewCommanderProfileSetup(catalog: DatabaseConnection, input: unknown): CommanderProfileSetupReview {
  const data = parse(reviewInputSchema, structuredClone(input));
  const artifact = parseArtifact(data.artifact, data.format);
  requireInitial(catalog, artifact.profileId, data.format);
  if (factsId(catalog) !== data.factsSourceSnapshotId)
    throw new CommanderProfileSetupError("Commander facts changed; review again.", "review-stale", 409);
  let installed: InstalledCommanderRulesProfile;
  try {
    installed = prepareCommanderRulesProfileInstallation(catalog, {
      artifact,
      format: data.format,
      catalogSourceSnapshotId: data.catalogSourceSnapshotId,
      ...(data.factsSourceSnapshotId === null ? {} : { factsSourceSnapshotId: data.factsSourceSnapshotId }),
    }).installed;
  } catch (cause) {
    throw new CommanderProfileSetupError(
      "The dated profile cannot be resolved against the selected catalog and facts.",
      "resolution-unavailable",
      422,
      { cause },
    );
  }
  const binding = {
    artifactSha256: installed.artifactSha256,
    profileId: artifact.profileId,
    effectiveDate: artifact.effectiveDate,
    catalogSourceSnapshotId: data.catalogSourceSnapshotId,
    factsSourceSnapshotId: data.factsSourceSnapshotId,
    expectedProfileHead: null,
  };
  return freeze({ ...binding, fingerprint: fingerprint(binding), artifact, installed });
}
/** Composes the existing generic guarded installation pipeline; no alternate mutation SQL. */
export function prepareCommanderProfileSetupUserWrite(
  catalog: DatabaseConnection,
  input: unknown,
): CatalogUserWritePlan<InstalledCommanderRulesProfile> {
  const data = freeze(parse(applyInputSchema, structuredClone(input)));
  const review = reviewCommanderProfileSetup(catalog, {
    artifact: data.artifact,
    format: data.format,
    catalogSourceSnapshotId: data.catalogSourceSnapshotId,
    factsSourceSnapshotId: data.factsSourceSnapshotId,
  });
  if (
    review.fingerprint !== data.fingerprint ||
    review.artifactSha256 !== data.artifactSha256 ||
    data.expectedProfileHead !== null
  ) {
    throw new CommanderProfileSetupError("Commander profile review changed; review again.", "review-stale", 409);
  }
  const prepared = prepareRulesProfileUserWrite(catalog, {
    artifact: review.artifact,
    format: data.format,
    catalogSourceSnapshotId: review.catalogSourceSnapshotId,
    ...(review.factsSourceSnapshotId === null ? {} : { factsSourceSnapshotId: review.factsSourceSnapshotId }),
    installedAt: data.installedAt ?? new Date().toISOString(),
  });
  return freeze({
    registry: prepared.registry,
    apply(user: DatabaseConnection) {
      requireInitial(user, review.profileId, data.format);
      if (factsId(user) !== review.factsSourceSnapshotId)
        throw new CommanderProfileSetupError(
          "Commander facts changed at write time; review again.",
          "review-stale",
          409,
        );
      const current = reviewCommanderProfileSetup(catalog, {
        artifact: review.artifact,
        format: data.format,
        catalogSourceSnapshotId: review.catalogSourceSnapshotId,
        factsSourceSnapshotId: review.factsSourceSnapshotId,
      });
      if (current.fingerprint !== data.fingerprint)
        throw new CommanderProfileSetupError("Commander profile review changed at write time.", "review-stale", 409);
      return prepared.apply(user);
    },
  });
}
const advanceInputSchema = reviewInputSchema.extend({ expectedProfileHead: headSchema });
const advanceApplyInputSchema = advanceInputSchema.extend({
  artifactSha256: sha256Schema,
  fingerprint: sha256Schema,
  installedAt: timestampSchema.optional(),
});
export interface CommanderProfileAdvanceReview extends Omit<CommanderProfileSetupReview, "expectedProfileHead"> {
  expectedProfileHead: CommanderProfileSetupProfileHead;
  previousCatalogSourceSnapshotId: string;
}
// Rules content with the identity removed: a re-pin may change where the profile is pinned, never what it says.
const rulesContentSha256 = (artifact: CommanderRulesProfileArtifact): string =>
  hashCommanderRulesContent({ ...artifact, profileId: "content" });
/**
 * Readonly review of re-pinning the selected profile to the active catalog. Profiles are immutable, so the
 * re-pin installs the same rules under a derived profile ID (`<artifact id>+pin-<snapshot prefix>`).
 */
export function reviewCommanderProfileAdvance(
  catalog: DatabaseConnection,
  input: unknown,
): CommanderProfileAdvanceReview {
  const data = parse(advanceInputSchema, structuredClone(input));
  const candidate = parseArtifact(data.artifact, data.format);
  if (!hasProfileSchema(catalog))
    throw new CommanderProfileSetupError("Commander profile storage is unavailable.", "schema-unavailable", 503);
  const head = readHead(catalog, data.format);
  const active = readActive(catalog, head, data.format);
  if (!head || !active)
    throw new CommanderProfileSetupError("No Commander profile is selected to advance.", "no-active-profile", 409);
  if (JSON.stringify(head) !== JSON.stringify(data.expectedProfileHead))
    throw new CommanderProfileSetupError("The selected Commander profile changed; review again.", "review-stale", 409);
  if (factsId(catalog) !== data.factsSourceSnapshotId)
    throw new CommanderProfileSetupError("Commander facts changed; review again.", "review-stale", 409);
  const stored = catalog.sqlite
    .prepare("SELECT source_artifact_json FROM commander_rules_profiles WHERE profile_id=?")
    .get(head.profileId) as { source_artifact_json: string };
  const storedArtifact = commanderRulesProfileArtifactSchema.parse(JSON.parse(stored.source_artifact_json));
  if (rulesContentSha256(storedArtifact) !== rulesContentSha256(candidate))
    throw new CommanderProfileSetupError(
      "The candidate changes the profile rules; install it as a new profile instead.",
      "profile-content-differs",
      409,
    );
  if (
    active.catalogSourceSnapshotId === data.catalogSourceSnapshotId &&
    (active.factsSourceSnapshotId ?? null) === data.factsSourceSnapshotId
  )
    throw new CommanderProfileSetupError("The selected profile already matches this catalog.", "profile-current", 409);
  // The suffix covers the whole pin (catalog and facts) and replaces any earlier suffix, so IDs never grow.
  const pin = createHash("sha256")
    .update(`${data.catalogSourceSnapshotId}:${data.factsSourceSnapshotId ?? ""}`)
    .digest("hex")
    .slice(0, 8);
  const profileId = `${candidate.profileId.replace(/\+pin-[0-9a-f]{8}$/, "")}+pin-${pin}`;
  if (profileId.length > 100)
    throw new CommanderProfileSetupError("The re-pinned profile ID would be too long.", "profile-id-too-long", 409);
  const artifact = parse(commanderRulesProfileArtifactSchema, { ...candidate, profileId });
  if (catalog.sqlite.prepare("SELECT 1 FROM commander_rules_profiles WHERE profile_id=?").get(profileId))
    throw new CommanderProfileSetupError("The re-pinned profile ID already exists.", "candidate-id-collision", 409);
  let installed: InstalledCommanderRulesProfile;
  try {
    installed = prepareCommanderRulesProfileInstallation(catalog, {
      artifact,
      format: data.format,
      catalogSourceSnapshotId: data.catalogSourceSnapshotId,
      ...(data.factsSourceSnapshotId === null ? {} : { factsSourceSnapshotId: data.factsSourceSnapshotId }),
    }).installed;
  } catch (cause) {
    throw new CommanderProfileSetupError(
      "The dated profile cannot be resolved against the selected catalog and facts.",
      "resolution-unavailable",
      422,
      { cause },
    );
  }
  const binding = {
    artifactSha256: installed.artifactSha256,
    profileId,
    effectiveDate: artifact.effectiveDate,
    catalogSourceSnapshotId: data.catalogSourceSnapshotId,
    factsSourceSnapshotId: data.factsSourceSnapshotId,
    expectedProfileHead: head,
    previousCatalogSourceSnapshotId: active.catalogSourceSnapshotId,
  };
  return freeze({ ...binding, fingerprint: fingerprint(binding), artifact, installed });
}
/** Guarded re-pin: refuses a stale or unreviewed request and changes nothing. */
export function prepareCommanderProfileAdvanceUserWrite(
  catalog: DatabaseConnection,
  input: unknown,
): CatalogUserWritePlan<InstalledCommanderRulesProfile> {
  const data = freeze(parse(advanceApplyInputSchema, structuredClone(input)));
  const review = reviewCommanderProfileAdvance(catalog, {
    artifact: data.artifact,
    format: data.format,
    catalogSourceSnapshotId: data.catalogSourceSnapshotId,
    factsSourceSnapshotId: data.factsSourceSnapshotId,
    expectedProfileHead: data.expectedProfileHead,
  });
  if (review.fingerprint !== data.fingerprint || review.artifactSha256 !== data.artifactSha256)
    throw new CommanderProfileSetupError("Commander profile review changed; review again.", "review-stale", 409);
  const prepared = prepareRulesProfileUserWrite(catalog, {
    artifact: review.artifact,
    format: data.format,
    catalogSourceSnapshotId: review.catalogSourceSnapshotId,
    ...(review.factsSourceSnapshotId === null ? {} : { factsSourceSnapshotId: review.factsSourceSnapshotId }),
    installedAt: data.installedAt ?? new Date().toISOString(),
  });
  return freeze({
    registry: prepared.registry,
    apply(user: DatabaseConnection) {
      if (JSON.stringify(readHead(user, data.format)) !== JSON.stringify(review.expectedProfileHead))
        throw new CommanderProfileSetupError(
          "The selected Commander profile changed at write time.",
          "review-stale",
          409,
        );
      if (factsId(user) !== review.factsSourceSnapshotId)
        throw new CommanderProfileSetupError(
          "Commander facts changed at write time; review again.",
          "review-stale",
          409,
        );
      const current = reviewCommanderProfileAdvance(catalog, {
        artifact: data.artifact,
        format: data.format,
        catalogSourceSnapshotId: data.catalogSourceSnapshotId,
        factsSourceSnapshotId: data.factsSourceSnapshotId,
        expectedProfileHead: data.expectedProfileHead,
      });
      if (current.fingerprint !== data.fingerprint)
        throw new CommanderProfileSetupError("Commander profile review changed at write time.", "review-stale", 409);
      return prepared.apply(user);
    },
  });
}

const evaluatorVersion = "commander-legality-v1";
const activationIntentSchema = z.strictObject({
  version: z.literal(1),
  expectedHead: headSchema.nullable(),
  editionId: headSchema.shape.profileId,
  fingerprint: sha256Schema,
  effectiveDate: dateSchema,
  observedOn: dateSchema,
  installedAt: timestampSchema,
  catalogSourceSnapshotId: snapshotIdSchema,
  factsSourceSnapshotId: snapshotIdSchema.nullable(),
  evaluatorVersion: z.literal(evaluatorVersion),
  sourceProfileId: headSchema.shape.profileId,
  sourceArtifactSha256: sha256Schema,
  resolvedSha256: sha256Schema,
});
type ActivationIntent = z.infer<typeof activationIntentSchema>;
type PendingActivation = { attempt_id: string; intent_json: string; committed_date: string | null };
type ActivationReceipt = {
  decision: "applied" | "already-applied" | "not-applied";
  editionId: string;
  fingerprint: string;
};
type ActivationStores = { reader: CatalogReadStore; writer: CatalogWriteStore };
const emptyRegistry = { oracles: [], printings: [], finishes: [], images: [] };

function requireActivationStorage(connection: DatabaseConnection): void {
  if (!hasCommanderProfileActivationStorage(connection.sqlite))
    throw new CommanderProfileSetupError(
      "Commander profile activation requires a store upgrade.",
      "activation-upgrade-required",
      409,
    );
}

function pendingActivation(connection: DatabaseConnection): PendingActivation | undefined {
  return connection.sqlite
    .prepare("SELECT attempt_id,intent_json,committed_date FROM commander_profile_activations WHERE receipt IS NULL")
    .get() as PendingActivation | undefined;
}

function requireNoPendingActivation(connection: DatabaseConnection): void {
  if (pendingActivation(connection))
    throw new CommanderProfileSetupError(
      "A Commander profile activation needs reconciliation.",
      "activation-pending",
      409,
    );
}

function storedArtifact(connection: DatabaseConnection, profileId: string): CommanderRulesProfileArtifact {
  const json = connection.sqlite
    .prepare("SELECT source_artifact_json FROM commander_rules_profiles WHERE profile_id=?")
    .pluck()
    .get(profileId) as string;
  return commanderRulesProfileArtifactSchema.parse(JSON.parse(json));
}

function decideActivation(
  connection: DatabaseConnection,
  candidates: readonly CommanderProfileActivationCandidate[],
  catalogSourceSnapshotId: string,
  head: CommanderProfileSetupProfileHead | null,
  today: string,
  format: string,
): CommanderProfileActivationDecision {
  const otherFormat = candidates.some(({ artifact }) => {
    const parsed = commanderRulesProfileArtifactSchema.safeParse(artifact);
    return parsed.success && parsed.data.format !== format;
  });
  if (otherFormat) return { decision: "refuse", reason: "candidate-invalid" };
  const active = readActive(connection, head, format);
  const lastAcceptedObservationDate = connection.sqlite
    .prepare("SELECT max(committed_date) FROM commander_profile_activations")
    .pluck()
    .get() as string | null;
  return decideCommanderProfileActivation({
    candidates,
    today,
    lastAcceptedObservationDate,
    currentPins: { catalogSourceSnapshotId, factsSourceSnapshotId: factsId(connection), evaluatorVersion },
    head: active && {
      artifact: storedArtifact(connection, active.profile.profileId),
      editionId: active.profile.profileId,
      catalogSourceSnapshotId: active.catalogSourceSnapshotId,
      factsSourceSnapshotId: active.factsSourceSnapshotId ?? null,
      evaluatorVersion,
    },
  });
}

function activationStale(): never {
  throw new CommanderProfileSetupError("Commander profile activation changed; prepare again.", "activation-stale", 409);
}

// Version-1 rules are left out so an intent written before profiles carried them still matches its profile.
const resolvedProfileSha256 = (installed: InstalledCommanderRulesProfile) =>
  createHash("sha256")
    .update(JSON.stringify({ ...installed, profile: withoutVersion1Rules(installed.profile) }))
    .digest("hex");

/** Call under the coordinator's serial mutation slot, using its current core-issued stores. */
export async function activateCommanderProfile(
  stores: ActivationStores,
  candidates: readonly CommanderProfileActivationCandidate[],
  options: {
    format?: string;
    clock?: () => Date;
    fault?: (point: "after-intent" | "before-commit" | "after-commit") => void;
  } = {},
): Promise<CommanderProfileActivationDecision | ActivationReceipt> {
  const sealedCandidates = freeze(structuredClone(candidates));
  const format = options.format ?? commanderRulesFormat;
  const clock = options.clock ?? (() => new Date());
  const lease = await stores.reader.acquire();
  const catalog = lease.connection;
  const attemptId = randomUUID();
  try {
    requireActivationStorage(catalog);
    requireNoPendingActivation(catalog);
    const now = clock();
    const today = Number.isFinite(now.valueOf()) ? now.toISOString().slice(0, 10) : "";
    const expectedHead = readHead(catalog, format);
    const selected = decideActivation(catalog, sealedCandidates, lease.sourceSnapshotId, expectedHead, today, format);
    if (selected.decision !== "install") return selected;
    const edition = sealedCandidates
      .map(prepareCommanderProfileActivationEdition)
      .findLast((candidate) => candidate?.fingerprint === selected.fingerprint)!;
    const artifact = { ...edition.artifact, profileId: selected.editionId };
    const installation = {
      artifact,
      format,
      catalogSourceSnapshotId: edition.pins.catalogSourceSnapshotId,
      factsSourceSnapshotId: edition.pins.factsSourceSnapshotId ?? undefined,
      installedAt: now.toISOString(),
    };
    let installed: InstalledCommanderRulesProfile;
    let prepared: CatalogUserWritePlan<InstalledCommanderRulesProfile>;
    try {
      ({ installed } = prepareCommanderRulesProfileInstallation(catalog, installation));
      prepared = prepareRulesProfileUserWrite(catalog, installation);
    } catch (cause) {
      throw new CommanderProfileSetupError(
        "The candidate cannot be resolved against the selected catalog and facts.",
        "resolution-unavailable",
        422,
        { cause },
      );
    }
    const intent = activationIntentSchema.parse({
      version: 1,
      expectedHead,
      editionId: selected.editionId,
      fingerprint: selected.fingerprint,
      effectiveDate: selected.effectiveDate,
      observedOn: today,
      installedAt: installation.installedAt,
      catalogSourceSnapshotId: edition.pins.catalogSourceSnapshotId,
      factsSourceSnapshotId: edition.pins.factsSourceSnapshotId,
      evaluatorVersion,
      sourceProfileId: edition.artifact.profileId,
      sourceArtifactSha256: hashCommanderRulesProfileArtifact(edition.artifact),
      resolvedSha256: resolvedProfileSha256(installed),
    });
    const intentJson = JSON.stringify(intent);
    const recheck = (user: DatabaseConnection) => {
      const head = readHead(user, format);
      if (
        JSON.stringify(head) !== JSON.stringify(intent.expectedHead) ||
        factsId(user) !== intent.factsSourceSnapshotId ||
        user.sqlite.prepare("SELECT 1 FROM commander_rules_profiles WHERE profile_id=?").get(intent.editionId)
      )
        activationStale();
      const now = clock();
      const date = Number.isFinite(now.valueOf()) ? now.toISOString().slice(0, 10) : "";
      const current = decideActivation(catalog, sealedCandidates, lease.sourceSnapshotId, head, date, format);
      if (current.decision === "clock-invalid") return current;
      if (date < intent.observedOn) return { decision: "clock-invalid", reason: "backward-clock" } as const;
      if (
        current.decision !== "install" ||
        current.fingerprint !== intent.fingerprint ||
        current.editionId !== intent.editionId ||
        current.effectiveDate !== intent.effectiveDate
      )
        activationStale();
      return date;
    };
    const refused = await stores.writer.apply(
      lease,
      freeze({
        registry: emptyRegistry,
        apply(user: DatabaseConnection) {
          requireNoPendingActivation(user);
          const date = recheck(user);
          if (typeof date !== "string") return date;
          user.sqlite
            .prepare("INSERT INTO commander_profile_activations(attempt_id,intent_json) VALUES (?,?)")
            .run(attemptId, intentJson);
          return null;
        },
      }),
    );
    if (refused) return refused;
    options.fault?.("after-intent");
    const clockFailure = await stores.writer
      .apply(
        lease,
        freeze({
          registry: prepared.registry,
          apply(user: DatabaseConnection) {
            const row = pendingActivation(user);
            if (row?.attempt_id !== attemptId || row.intent_json !== intentJson || row.committed_date !== null)
              activationStale();
            const date = recheck(user);
            if (typeof date !== "string") {
              // Throw here so registry writes also roll back.
              throw new CommanderProfileSetupError("Commander profile activation clock changed.", date.reason, 409);
            }
            if (resolvedProfileSha256(prepared.apply(user)) !== intent.resolvedSha256) activationStale();
            user.sqlite
              .prepare("UPDATE commander_profile_activations SET committed_date=? WHERE attempt_id=?")
              .run(date, attemptId);
            options.fault?.("before-commit");
          },
        }),
      )
      .catch((error: unknown) => {
        if (
          error instanceof CommanderProfileSetupError &&
          (error.code === "invalid-date" || error.code === "backward-clock")
        )
          return { decision: "clock-invalid", reason: error.code } as const;
        throw error;
      });
    if (clockFailure) return clockFailure;
    options.fault?.("after-commit");
  } finally {
    lease.release();
  }
  // The profile write advanced the reference epoch, so obtain a new lease for the receipt.
  const receiptLease = await stores.reader.acquire();
  try {
    if (receiptLease.storeId !== lease.storeId) activationStale();
    const receipt = await recordActivationReceipt(stores.writer, receiptLease, attemptId);
    if (!receipt) activationStale();
    return receipt;
  } finally {
    receiptLease.release();
  }
}

function recordActivationReceipt(
  writer: CatalogWriteStore,
  lease: CatalogReadLease,
  committedAttempt?: string,
): Promise<ActivationReceipt | null> {
  requireActivationStorage(lease.connection);
  return writer.apply(
    lease,
    freeze({
      registry: emptyRegistry,
      apply(user: DatabaseConnection) {
        const row = pendingActivation(user);
        if (committedAttempt !== undefined && row?.attempt_id !== committedAttempt) activationStale();
        if (!row) return null;
        let intent: ActivationIntent;
        try {
          intent = activationIntentSchema.parse(JSON.parse(row.intent_json));
        } catch (cause) {
          throw new CommanderProfileSetupError(
            "Stored activation intent is malformed.",
            "activation-evidence-invalid",
            500,
            { cause },
          );
        }
        const invalidEvidence = () => {
          throw new CommanderProfileSetupError(
            "Stored activation evidence does not match.",
            "activation-evidence-invalid",
            500,
          );
        };
        let decision: ActivationReceipt["decision"];
        if (row.committed_date === null) {
          if (
            committedAttempt !== undefined ||
            user.sqlite.prepare("SELECT 1 FROM commander_rules_profiles WHERE profile_id=?").get(intent.editionId)
          )
            invalidEvidence();
          decision = "not-applied";
        } else {
          const date = dateSchema.safeParse(row.committed_date);
          const format = user.sqlite
            .prepare("SELECT format FROM commander_rules_profiles WHERE profile_id=?")
            .pluck()
            .get(intent.editionId) as string | undefined;
          if (format === undefined) return invalidEvidence();
          const head = readHead(user, format);
          const installed = readActive(user, head, format);
          if (
            !date.success ||
            date.data < intent.observedOn ||
            date.data < intent.effectiveDate ||
            head?.profileId !== intent.editionId ||
            head.updatedAt !== intent.installedAt ||
            !installed ||
            resolvedProfileSha256(installed) !== intent.resolvedSha256 ||
            installed.catalogSourceSnapshotId !== intent.catalogSourceSnapshotId ||
            (installed.factsSourceSnapshotId ?? null) !== intent.factsSourceSnapshotId ||
            installed.profile.effectiveDate !== intent.effectiveDate
          )
            return invalidEvidence();
          const artifact = storedArtifact(user, intent.editionId);
          const edition = prepareCommanderProfileActivationEdition({ ...intent, artifact });
          if (
            edition?.fingerprint !== intent.fingerprint ||
            edition.editionId !== intent.editionId ||
            hashCommanderRulesProfileArtifact({ ...artifact, profileId: intent.sourceProfileId }) !==
              intent.sourceArtifactSha256
          )
            invalidEvidence();
          decision = committedAttempt === undefined ? "already-applied" : "applied";
        }
        user.sqlite
          .prepare("UPDATE commander_profile_activations SET receipt=? WHERE attempt_id=?")
          .run(decision, row.attempt_id);
        return { decision, editionId: intent.editionId, fingerprint: intent.fingerprint };
      },
    }),
  );
}

/** On restart, under the serial mutation slot, issue a receipt without invoking the installer. */
export async function reconcileCommanderProfileActivation(stores: ActivationStores): Promise<ActivationReceipt | null> {
  const lease = await stores.reader.acquire();
  try {
    return await recordActivationReceipt(stores.writer, lease);
  } finally {
    lease.release();
  }
}
