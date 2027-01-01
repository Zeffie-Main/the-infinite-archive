import { createHash } from "node:crypto";
import {
  type CommanderRulesProfile,
  commanderCatalogLegalityProjectionSchema,
  commanderRulesProfileSchema,
  commanderRulesSourceSchema,
  type FormatRules,
  formatRulesSchema,
  nonEmptyTextSchema,
  oracleIdSchema,
  rulesFormatSchema,
  sha256Schema,
  snapshotIdSchema,
  timestampSchema,
} from "@mtg-tool/shared";
import { z } from "zod";
import { catalogForUserWrite } from "./catalog-user-write-context.js";
import { getActiveCommanderCatalogFactSnapshot } from "./commander-catalog-store.js";
import { independentCommanderFactsSnapshot, readIndependentCommanderFacts } from "./commander-facts-store.js";
import type { DatabaseConnection } from "./database.js";

const exactEnglishNameSchema = nonEmptyTextSchema.max(500);
const uniqueExactNames = z
  .array(exactEnglishNameSchema)
  .min(1)
  .max(500)
  .refine((names) => new Set(names).size === names.length, "Exact English names must be unique");
const uniqueExactNamesAllowEmpty = z
  .array(exactEnglishNameSchema)
  .max(500)
  .refine((names) => new Set(names).size === names.length, "Exact English names must be unique");

const conditionalRestrictionSchema = z
  .object({
    englishName: exactEnglishNameSchema,
    restriction: z.literal("companion-only"),
  })
  .strict();

/** The one format installed profiles had before each format got its own head, and still the default. */
export const commanderRulesFormat = "commander-paper-multiplayer";

/**
 * The rules every version-1 artifact and profile row was written under, before profiles carried them.
 *
 * Two adapters fill them in, and only for version-1 data: installing a `schemaVersion: 1` artifact, and
 * `parseInstalledProfile` reading a stored row with no rule at all. Both complete the value in memory; stored
 * bytes and artifact hashes never change. They are Commander's rules, so version 1 stays Commander-only and no
 * other format is ever completed with them. A `schemaVersion: 2` artifact must state all four rules itself.
 */
const version1Rules: FormatRules = {
  deckSize: { state: "known", value: { exact: 100 } },
  copyLimit: { state: "known", value: 1 },
  sideboard: { state: "known", value: { kind: "not-allowed" } },
  commander: { state: "known", value: { required: true, min: 1, max: 2, colorIdentity: true } },
};
const ruleKeys = Object.keys(version1Rules) as (keyof FormatRules)[];

// A format without commanders has no such key, and canonical JSON cannot write an undefined one.
const pickRules = (value: Partial<FormatRules>) =>
  Object.fromEntries(ruleKeys.flatMap((key) => (value[key] === undefined ? [] : [[key, value[key]]])));

/** The rules an artifact installs. */
export function commanderRulesProfileArtifactRules(artifact: CommanderRulesProfileArtifact): FormatRules {
  return artifact.schemaVersion === 1 ? version1Rules : formatRulesSchema.parse(pickRules(artifact));
}

/**
 * Drops a Commander rule block that says exactly what version 1 implied, so the same rules compare and hash the same
 * whether or not they are written out. Anything else is returned untouched.
 */
export function withoutVersion1Rules<T extends { format: string } & Partial<FormatRules>>(
  value: T,
): Omit<T, keyof FormatRules> {
  if (value.format !== commanderRulesFormat) return value;
  if (canonicalJson(pickRules(value)) !== canonicalJson(version1Rules)) return value;
  return Object.fromEntries(
    Object.entries(value).filter(([key]) => !ruleKeys.includes(key as keyof FormatRules)),
  ) as Omit<T, keyof FormatRules>;
}

const artifactV1Schema = z
  .object({
    schemaVersion: z.literal(1),
    profileId: nonEmptyTextSchema.max(100),
    format: z.literal(commanderRulesFormat),
    effectiveDate: z.iso.date(),
    updatePolicy: z.literal("new-profile-on-source-change"),
    sources: z.array(commanderRulesSourceSchema).min(1).max(4),
    bannedEnglishNames: uniqueExactNames,
    /** Scryfall's `game_changer` set; bracket evidence, never a legality input. */
    gameChangerEnglishNames: uniqueExactNamesAllowEmpty.optional(),
    conditionalRestrictions: z
      .array(conditionalRestrictionSchema)
      .max(50)
      .refine(
        (restrictions) =>
          new Set(restrictions.map((restriction) => restriction.englishName)).size === restrictions.length,
        "Conditional restriction names must be unique",
      ),
  })
  .strict();

/**
 * A reviewed, offline rules-source artifact. It deliberately contains exact
 * English names rather than guessed Oracle IDs; installation resolves those
 * names once against an explicitly selected catalog snapshot.
 */
export const commanderRulesProfileArtifactSchema = z
  .discriminatedUnion("schemaVersion", [
    artifactV1Schema,
    artifactV1Schema.extend({
      schemaVersion: z.literal(2),
      format: rulesFormatSchema,
      bannedEnglishNames: uniqueExactNamesAllowEmpty,
      ...formatRulesSchema.shape,
    }),
  ])
  .superRefine((artifact, context) => {
    if (artifact.format === commanderRulesFormat) {
      if (artifact.bannedEnglishNames.length === 0)
        context.addIssue({
          code: "custom",
          path: ["bannedEnglishNames"],
          message: "Commander needs its banned cards",
        });
      if (artifact.schemaVersion === 2 && !artifact.commander)
        context.addIssue({ code: "custom", path: ["commander"], message: "Commander needs its commander rule" });
    }
    const validation = commanderRulesProfileSchema.safeParse({
      schemaVersion: 1,
      profileId: artifact.profileId,
      format: artifact.format,
      effectiveDate: artifact.effectiveDate,
      updatePolicy: artifact.updatePolicy,
      sources: artifact.sources,
      bannedOracleIds: { state: "known", value: [] },
      companionBannedOracleIds: { state: "known", value: [] },
    });
    if (!validation.success) {
      for (const issue of validation.error.issues) {
        context.addIssue({
          code: "custom",
          path: issue.path,
          message: issue.message,
        });
      }
    }
    for (const restriction of artifact.conditionalRestrictions) {
      if (artifact.bannedEnglishNames.includes(restriction.englishName)) {
        context.addIssue({
          code: "custom",
          path: ["conditionalRestrictions"],
          message: `${restriction.englishName} cannot be both flat-banned and conditionally restricted`,
        });
      }
    }
  });

export type CommanderRulesProfileArtifact = z.infer<typeof commanderRulesProfileArtifactSchema>;

const resolvedCardSchema = z
  .object({
    englishName: exactEnglishNameSchema,
    oracleId: oracleIdSchema,
  })
  .strict();

const resolvedConditionalRestrictionSchema = conditionalRestrictionSchema.extend({
  oracleId: oracleIdSchema,
});

/** A profile that names no banned card has no list of its own; that is not a list that bans nothing. */
const bannedIds = (cards: readonly { oracleId: string }[]) =>
  cards.length > 0
    ? { state: "known", value: cards.map((card) => card.oracleId) }
    : { state: "unknown", reason: "not-in-source" };

export const installedCommanderRulesProfileSchema = z
  .object({
    schemaVersion: z.literal(1),
    artifactSha256: sha256Schema,
    catalogSourceSnapshotId: snapshotIdSchema,
    factsSourceSnapshotId: snapshotIdSchema.optional(),
    installedAt: timestampSchema,
    profile: commanderRulesProfileSchema,
    bannedCards: z.array(resolvedCardSchema).max(500),
    conditionalRestrictions: z.array(resolvedConditionalRestrictionSchema).max(50),
  })
  .strict()
  .superRefine((installed, context) => {
    if (installed.bannedCards.length === 0 && installed.profile.format === commanderRulesFormat) {
      context.addIssue({ code: "custom", path: ["bannedCards"], message: "Commander needs its banned cards" });
    }
    if (JSON.stringify(installed.profile.bannedOracleIds) !== JSON.stringify(bannedIds(installed.bannedCards))) {
      context.addIssue({
        code: "custom",
        path: ["profile", "bannedOracleIds"],
        message: "Resolved banned cards must exactly match the profile Oracle IDs",
      });
    }
    const companionBannedIds = installed.conditionalRestrictions
      .filter((restriction) => restriction.restriction === "companion-only")
      .map((restriction) => restriction.oracleId);
    if (
      installed.profile.companionBannedOracleIds.state !== "known" ||
      JSON.stringify(installed.profile.companionBannedOracleIds.value) !== JSON.stringify(companionBannedIds)
    ) {
      context.addIssue({
        code: "custom",
        path: ["profile", "companionBannedOracleIds"],
        message: "Resolved companion-only restrictions must exactly match the profile Oracle IDs",
      });
    }
  });

export type InstalledCommanderRulesProfile = z.infer<typeof installedCommanderRulesProfileSchema>;

export interface InstallCommanderRulesProfileInput {
  artifact: unknown;
  /** The format this install is for; an artifact of any other format is refused. */
  format?: string;
  catalogSourceSnapshotId: string;
  factsSourceSnapshotId?: string;
  installedAt?: string;
}

interface SnapshotRow {
  id: string;
  provider: string;
  feed: string;
  status: string;
  provider_updated_at: string | null;
  provider_updated_state: string;
  provider_updated_reason: string | null;
  retrieved_at: string;
  content_sha256: string;
  source_schema: string;
}

interface OracleRow {
  oracle_id: string;
}

interface StoredProfileRow {
  artifact_sha256: string;
  catalog_source_snapshot_id: string;
  installed_artifact_json: string;
}

/** Hash the canonical parsed artifact, independent of JSON key order. */
export function hashCommanderRulesProfileArtifact(input: unknown): string {
  const artifact = commanderRulesProfileArtifactSchema.parse(input);
  return createHash("sha256").update(canonicalJson(artifact), "utf8").digest("hex");
}

/**
 * Install and activate one immutable profile in a single immediate transaction.
 * This function performs no network access. A source change must be supplied as
 * a distinct artifact/profile ID and explicitly installed by the caller.
 */
export function installCommanderRulesProfile(
  connection: DatabaseConnection,
  input: InstallCommanderRulesProfileInput,
): InstalledCommanderRulesProfile {
  const install = connection.sqlite.transaction(() => {
    const { artifact, installed } = prepareCommanderRulesProfileInstallation(catalogForUserWrite(connection), input);
    const { artifactSha256, catalogSourceSnapshotId, installedAt, profile } = installed;

    const existing = connection.sqlite
      .prepare(`
        SELECT artifact_sha256, catalog_source_snapshot_id, installed_artifact_json
        FROM commander_rules_profiles
        WHERE profile_id = ?
      `)
      .get(profile.profileId) as StoredProfileRow | undefined;
    if (existing) {
      if (
        existing.artifact_sha256 !== artifactSha256 ||
        existing.catalog_source_snapshot_id !== catalogSourceSnapshotId ||
        parseInstalledProfile(existing.installed_artifact_json).factsSourceSnapshotId !==
          installed.factsSourceSnapshotId
      ) {
        throw new Error(`Commander rules profile ${profile.profileId} is immutable and already has different content.`);
      }
      const stored = parseInstalledProfile(existing.installed_artifact_json);
      activateProfileHead(connection, stored.profile, installedAt);
      return stored;
    }

    connection.sqlite
      .prepare(`
        INSERT INTO commander_rules_profiles (
          profile_id, schema_version, format, effective_date, artifact_sha256,
          catalog_source_snapshot_id, source_artifact_json, installed_artifact_json,
          installed_at
        ) VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        profile.profileId,
        profile.format,
        profile.effectiveDate,
        artifactSha256,
        catalogSourceSnapshotId,
        canonicalJson(artifact),
        canonicalJson(installed),
        installedAt,
      );
    activateProfileHead(connection, profile, installedAt);
    return installed;
  });

  return install.immediate();
}

/** Resolve an explicit offline installation against the named active catalog. */
export function prepareCommanderRulesProfileInstallation(
  connection: DatabaseConnection,
  input: InstallCommanderRulesProfileInput,
) {
  const artifact = commanderRulesProfileArtifactSchema.parse(input.artifact);
  const format = input.format ?? commanderRulesFormat;
  if (artifact.format !== format)
    throw new Error(`Rules profile ${artifact.profileId} is for ${artifact.format}, not ${format}.`);
  const catalogSourceSnapshotId = snapshotIdSchema.parse(input.catalogSourceSnapshotId);
  const installedAt = timestampSchema.parse(input.installedAt ?? new Date().toISOString());
  const artifactSha256 = hashCommanderRulesProfileArtifact(artifact);
  const factsSourceSnapshotId =
    input.factsSourceSnapshotId === undefined ? undefined : snapshotIdSchema.parse(input.factsSourceSnapshotId);

  const snapshot = connection.sqlite
    .prepare(`
      SELECT id, provider, feed, provider_updated_at, provider_updated_state, provider_updated_reason,
        retrieved_at, content_sha256, source_schema, status
      FROM source_snapshots
      WHERE id = ?
    `)
    .get(catalogSourceSnapshotId) as SnapshotRow | undefined;
  if (!snapshot) {
    throw new Error(`Named catalog snapshot ${catalogSourceSnapshotId} does not exist.`);
  }
  if (snapshot.status !== "active") {
    throw new Error(`Named catalog snapshot ${catalogSourceSnapshotId} is stale (${snapshot.status}), not active.`);
  }

  const available = factsSourceSnapshotId
    ? independentCommanderFactsSnapshot(connection)
    : getActiveCommanderCatalogFactSnapshot(connection, {
        provider: snapshot.provider,
        feed: snapshot.feed,
      });
  if (available.state !== "available" || available.snapshotId !== (factsSourceSnapshotId ?? snapshot.id)) {
    const detail = available.state === "unavailable" ? `: ${available.reason}` : "";
    throw new Error(`Named catalog snapshot ${catalogSourceSnapshotId} has no complete Commander facts${detail}.`);
  }

  const bannedCards = artifact.bannedEnglishNames.map((englishName) => ({
    englishName,
    oracleId: resolveExactOracleId(
      connection,
      factsSourceSnapshotId ?? snapshot.id,
      englishName,
      !!factsSourceSnapshotId,
    ),
  }));
  const conditionalRestrictions = artifact.conditionalRestrictions.map((restriction) => ({
    ...restriction,
    oracleId: resolveExactOracleId(
      connection,
      factsSourceSnapshotId ?? snapshot.id,
      restriction.englishName,
      !!factsSourceSnapshotId,
    ),
  }));
  const profile: CommanderRulesProfile = commanderRulesProfileSchema.parse({
    schemaVersion: 1,
    profileId: artifact.profileId,
    format: artifact.format,
    effectiveDate: artifact.effectiveDate,
    updatePolicy: artifact.updatePolicy,
    sources: artifact.sources,
    bannedOracleIds: bannedIds(bannedCards),
    companionBannedOracleIds: {
      state: "known",
      value: conditionalRestrictions
        .filter((restriction) => restriction.restriction === "companion-only")
        .map((restriction) => restriction.oracleId),
    },
    ...commanderRulesProfileArtifactRules(artifact),
  });
  const installed = installedCommanderRulesProfileSchema.parse({
    schemaVersion: 1,
    artifactSha256,
    catalogSourceSnapshotId,
    ...(factsSourceSnapshotId ? { factsSourceSnapshotId } : {}),
    installedAt,
    profile,
    bannedCards,
    conditionalRestrictions,
  });

  return { artifact, installed, snapshot };
}

export function getActiveCommanderRulesProfile(
  connection: DatabaseConnection,
  format: string = commanderRulesFormat,
): InstalledCommanderRulesProfile | undefined {
  const row = connection.sqlite
    .prepare(`
      SELECT profile.installed_artifact_json
      FROM commander_rules_profile_heads head
      JOIN commander_rules_profiles profile ON profile.profile_id = head.profile_id
      WHERE head.format = ?
    `)
    .get(format) as { installed_artifact_json: string } | undefined;
  if (!row) return undefined;
  const installed = parseInstalledProfile(row.installed_artifact_json);
  requireHeadFormat(installed.profile, format);
  return installed;
}

/** The retained source artifact behind the active head, for source-aware update comparisons. */
export function readActiveCommanderRulesProfileArtifact(
  connection: DatabaseConnection,
  format: string = commanderRulesFormat,
): CommanderRulesProfileArtifact | undefined {
  const row = connection.sqlite
    .prepare(`
      SELECT profile.source_artifact_json
      FROM commander_rules_profile_heads head
      JOIN commander_rules_profiles profile ON profile.profile_id = head.profile_id
      WHERE head.format = ?
    `)
    .get(format) as { source_artifact_json: string } | undefined;
  if (!row) return undefined;
  const artifact = commanderRulesProfileArtifactSchema.parse(JSON.parse(row.source_artifact_json));
  requireHeadFormat(artifact, format);
  return artifact;
}

/** The tables cannot tie a head to a profile of its own format, so a crossed head is refused here. */
function requireHeadFormat(profile: { profileId: string; format: string }, format: string): void {
  if (profile.format !== format)
    throw new Error(`The ${format} rules head selects ${profile.profileId}, a ${profile.format} profile.`);
}

function resolveExactOracleId(
  connection: DatabaseConnection,
  snapshotId: string,
  englishName: string,
  independent = false,
): string {
  let rows = independent
    ? (connection.sqlite
        .prepare(
          "SELECT oracle_id FROM commander_facts WHERE source_snapshot_id=? AND english_name=? ORDER BY oracle_id",
        )
        .all(snapshotId, englishName) as OracleRow[])
    : (connection.sqlite
        .prepare(`
      SELECT oracle.oracle_id
      FROM oracle_cards oracle
      JOIN commander_catalog_facts facts
        ON facts.oracle_id = oracle.oracle_id
       AND facts.source_snapshot_id = ?
      WHERE oracle.source_snapshot_id = ? AND oracle.name = ?
      ORDER BY oracle.oracle_id
    `)
        .all(snapshotId, snapshotId, englishName) as OracleRow[]);
  // Official lists can use a flip/DFC's front name while the feed's canonical
  // name contains both faces. Resolve only an exact sourced front face, never
  // a back face, localized name, substring or interchangeable-name guess.
  if (rows.length === 0) {
    const table = independent ? "commander_facts" : "commander_catalog_facts";
    const candidates = connection.sqlite
      .prepare(`
      SELECT facts.oracle_id, facts.facts_json
      FROM ${table} facts
      WHERE facts.source_snapshot_id = ? AND EXISTS (
        SELECT 1 FROM json_each(
          CASE WHEN json_valid(facts.facts_json) THEN facts.facts_json ELSE '{}' END,
          '$.characteristics'
        ) face
        WHERE (json_extract(face.value, '$.role') = 'front'
          OR (json_extract(face.value, '$.role') = 'single'
            AND json_extract(facts.facts_json, '$.layout.value') = 'flip'))
          AND json_extract(face.value, '$.faceIndex') = 0
          AND json_extract(face.value, '$.englishName') = ?
      ) ORDER BY facts.oracle_id
    `)
      .all(snapshotId, englishName) as { oracle_id: string; facts_json: string }[];
    rows = candidates.map((row) => {
      const projection = commanderCatalogLegalityProjectionSchema.parse(JSON.parse(row.facts_json));
      if (
        projection.oracleId !== row.oracle_id ||
        projection.sourceSnapshotId !== snapshotId ||
        projection.layout.state !== "known" ||
        !["flip", "transform", "modal_dfc"].includes(projection.layout.value)
      ) {
        throw new Error(`Exact rules-profile front identity ${JSON.stringify(englishName)} has invalid facts.`);
      }
      return { oracle_id: row.oracle_id };
    });
  }
  if (rows.length === 0) {
    throw new Error(
      `Exact rules-profile identity ${JSON.stringify(englishName)} is missing from catalog snapshot ${snapshotId}.`,
    );
  }
  if (rows.length !== 1) {
    throw new Error(
      `Exact rules-profile identity ${JSON.stringify(englishName)} is ambiguous in catalog snapshot ${snapshotId}.`,
    );
  }
  const oracleId = oracleIdSchema.parse(rows[0]!.oracle_id);
  if (independent) {
    const facts = readIndependentCommanderFacts(connection, [oracleId], snapshotId);
    if (facts.state !== "available" || facts.unavailableOracleIds.length !== 0) {
      throw new Error(
        `Exact rules-profile identity ${JSON.stringify(englishName)} has unavailable facts in ${snapshotId}.`,
      );
    }
  }
  return oracleId;
}

function activateProfileHead(connection: DatabaseConnection, profile: CommanderRulesProfile, updatedAt: string): void {
  connection.sqlite
    .prepare(`
      INSERT INTO commander_rules_profile_heads (format, profile_id, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT (format) DO UPDATE SET
        profile_id = excluded.profile_id,
        updated_at = excluded.updated_at
    `)
    .run(profile.format, profile.profileId, updatedAt);
}

function parseInstalledProfile(json: string): InstalledCommanderRulesProfile {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch (error) {
    throw new Error("Stored Commander rules profile is not valid JSON.", { cause: error });
  }
  if (raw && typeof raw === "object") {
    const installed = raw as Record<string, unknown>;
    const profile = installed.profile;
    const restrictions = installed.conditionalRestrictions;
    if (
      profile &&
      typeof profile === "object" &&
      !("companionBannedOracleIds" in profile) &&
      Array.isArray(restrictions)
    ) {
      const companionBannedOracleIds = restrictions.flatMap((restriction) => {
        if (!restriction || typeof restriction !== "object") return [];
        const value = restriction as Record<string, unknown>;
        return value.restriction === "companion-only" && typeof value.oracleId === "string" ? [value.oracleId] : [];
      });
      installed.profile = {
        ...(profile as Record<string, unknown>),
        companionBannedOracleIds: { state: "known", value: companionBannedOracleIds },
      };
    }
    // Only a row with no rule at all predates them; a partial block stays Unknown where it is silent.
    if (
      profile &&
      typeof profile === "object" &&
      "format" in profile &&
      profile.format === commanderRulesFormat &&
      !ruleKeys.some((key) => key in profile)
    ) {
      installed.profile = { ...(installed.profile as Record<string, unknown>), ...version1Rules };
    }
  }
  return installedCommanderRulesProfileSchema.parse(raw);
}

/**
 * Hash of an artifact's rules content for "same rules?" comparisons, so a version-2 artifact that writes out
 * the version-1 rules matches the version-1 artifact it replaces.
 */
export function hashCommanderRulesContent(artifact: CommanderRulesProfileArtifact): string {
  const content = withoutVersion1Rules(artifact);
  return hashCommanderRulesProfileArtifact(content === artifact ? artifact : { ...content, schemaVersion: 1 });
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value);
}
