import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { sha256File } from "./backup.js";
import { activeCommanderFactsRow } from "./commander-facts-store.js";
import {
  commanderRulesProfileArtifactSchema,
  type CommanderRulesProfileArtifact,
} from "./commander-rules-profile-store.js";
import type { DatabaseConnection } from "./database.js";

/** The one permitted Scryfall bulk interface; no per-card or other source is read. */
const COMMANDER_SCRYFALL_BULK_URL = "https://api.scryfall.com/bulk-data";
const COMMANDER_SCRYFALL_PROFILE_ID = "commander-scryfall-oracle-cards-v1";

const oracleCardSchema = z
  .object({
    oracle_id: z.uuid(),
    name: z.string().trim().min(1).max(500),
    legalities: z.object({ commander: z.string().trim().min(1).max(100) }).loose(),
    game_changer: z.boolean().nullable().optional(),
  })
  .loose();

export type CommanderScryfallProfileFailureReason =
  | "archive-missing"
  | "archive-hash-mismatch"
  | "archive-invalid"
  | "banned-name-unresolved"
  | "candidate-invalid"
  | "conditional-restriction-conflict"
  | "conditional-restrictions-unavailable";

export type CommanderScryfallProfileResult =
  | { state: "candidate"; artifact: CommanderRulesProfileArtifact }
  | { state: "unchanged" }
  | { state: "failed"; reason: CommanderScryfallProfileFailureReason; detail?: string };

type CommanderConditionalRestriction = CommanderRulesProfileArtifact["conditionalRestrictions"][number];

export interface CommanderScryfallProfilePrevious {
  bannedEnglishNames: readonly string[];
  gameChangerEnglishNames: readonly string[] | undefined;
  conditionalRestrictions: readonly CommanderConditionalRestriction[];
}

export interface CommanderScryfallProfileSource {
  /** The app's deck-kit `cards.json`, whose SHA-256 is recorded. */
  archivePath: string;
  /** SHA-256 of the app's card file. */
  contentSha256: string;
  /** Scryfall's bulk `updated_at` from the card file's `meta.json`; its date is the data date, never a Wizards rules date. */
  updatedAt: string;
  retrievedAt: string;
}

interface DeriveCommanderScryfallProfileInput {
  cards: readonly unknown[];
  contentSha256: string;
  updatedAt: string;
  retrievedAt: string;
  previous?: CommanderScryfallProfilePrevious | null;
  /** The reviewed Wizards restrictions; Scryfall legalities cannot express them. */
  conditionalRestrictions: readonly CommanderConditionalRestriction[];
  /** Resolution domain; defaults to the cards' own Oracle identities. */
  oracleIdentities?: readonly { oracleId: string; name: string }[];
}

function failed(reason: CommanderScryfallProfileFailureReason, detail?: string): CommanderScryfallProfileResult {
  return { state: "failed", reason, ...(detail === undefined ? {} : { detail }) };
}

const sameSet = (left: readonly string[] | undefined, right: readonly string[] | undefined): boolean =>
  left === undefined || right === undefined
    ? left === right
    : left.length === right.length && left.every((value) => right.includes(value));

const sameRestrictions = (
  left: readonly CommanderConditionalRestriction[],
  right: readonly CommanderConditionalRestriction[],
): boolean =>
  left.length === right.length &&
  left.every((restriction) =>
    right.some(
      (other) => other.englishName === restriction.englishName && other.restriction === restriction.restriction,
    ),
  );

/**
 * Pure derivation over one complete `oracle_cards` snapshot. Banned names must
 * resolve to exactly one Oracle identity; a truncated or schema-invalid input
 * and an unresolved name reject the whole candidate.
 */
export function deriveCommanderScryfallProfile(
  input: DeriveCommanderScryfallProfileInput,
): CommanderScryfallProfileResult {
  const cards: z.infer<typeof oracleCardSchema>[] = [];
  for (const raw of input.cards) {
    const card = oracleCardSchema.safeParse(raw);
    if (!card.success) return failed("archive-invalid", card.error.issues[0]?.message);
    cards.push(card.data);
  }
  if (cards.length === 0) return failed("archive-invalid", "The snapshot has no Oracle cards.");

  const banned = new Set<string>();
  const gameChangers = new Set<string>();
  let hasGameChangerField = false;
  for (const card of cards) {
    if (card.legalities.commander === "banned") banned.add(card.name);
    if (card.game_changer !== undefined && card.game_changer !== null) hasGameChangerField = true;
    if (card.game_changer === true) gameChangers.add(card.name);
  }
  if (banned.size === 0) return failed("archive-invalid", "The snapshot has no banned card.");
  for (const restriction of input.conditionalRestrictions) {
    if (banned.has(restriction.englishName)) {
      return failed(
        "conditional-restriction-conflict",
        `${restriction.englishName} cannot be both flat-banned and conditionally restricted.`,
      );
    }
  }

  const identities = new Map<string, Set<string>>();
  for (const identity of input.oracleIdentities ??
    cards.map((card) => ({ oracleId: card.oracle_id, name: card.name }))) {
    const ids = identities.get(identity.name) ?? new Set<string>();
    ids.add(identity.oracleId);
    identities.set(identity.name, ids);
  }
  for (const name of banned) {
    if (identities.get(name)?.size !== 1) {
      return failed("banned-name-unresolved", `Banned card ${JSON.stringify(name)} does not resolve to one Oracle ID.`);
    }
  }

  const bannedEnglishNames = [...banned].sort();
  /** Undefined means the snapshot never recorded the field, so Game Changers are Unknown, not empty. */
  const gameChangerEnglishNames = hasGameChangerField ? [...gameChangers].sort() : undefined;
  const previous = input.previous;
  if (
    previous &&
    sameSet(previous.bannedEnglishNames, bannedEnglishNames) &&
    sameSet(previous.gameChangerEnglishNames, gameChangerEnglishNames) &&
    sameRestrictions(previous.conditionalRestrictions, input.conditionalRestrictions)
  ) {
    return { state: "unchanged" };
  }

  const effectiveDate = input.updatedAt.slice(0, 10);
  const artifact = commanderRulesProfileArtifactSchema.safeParse({
    schemaVersion: 1,
    profileId: COMMANDER_SCRYFALL_PROFILE_ID,
    format: "commander-paper-multiplayer",
    effectiveDate,
    updatePolicy: "new-profile-on-source-change",
    sources: [
      {
        kind: "scryfall-oracle-cards",
        url: COMMANDER_SCRYFALL_BULK_URL,
        retrievedAt: input.retrievedAt,
        declaredEffectiveDate: effectiveDate,
        contentSha256: input.contentSha256,
      },
    ],
    bannedEnglishNames,
    ...(gameChangerEnglishNames === undefined ? {} : { gameChangerEnglishNames }),
    conditionalRestrictions: input.conditionalRestrictions,
  });
  if (!artifact.success) return failed("candidate-invalid", artifact.error.issues[0]?.message);
  return { state: "candidate", artifact: artifact.data };
}

/** The active facts snapshot's exact Oracle identities, the domain that resolves banned names. */
export function readCommanderScryfallOracleIdentities(
  connection: DatabaseConnection,
): readonly { oracleId: string; name: string }[] | undefined {
  const row = activeCommanderFactsRow(connection);
  if (!row) return undefined;
  return (
    connection.sqlite
      .prepare("SELECT oracle_id, english_name FROM commander_facts WHERE source_snapshot_id=? ORDER BY oracle_id")
      .all(row.id) as { oracle_id: string; english_name: string }[]
  ).map((card) => ({ oracleId: card.oracle_id, name: card.english_name }));
}

function normalizedDate(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

/** The deck-kit card file and its metadata, or undefined when missing, damaged or undated. */
export async function readCommanderScryfallProfileSource(
  directory: string,
): Promise<CommanderScryfallProfileSource | undefined> {
  let meta: { updated_at?: unknown; fetched_at?: unknown };
  try {
    meta = JSON.parse(await readFile(join(directory, "meta.json"), "utf8")) as {
      updated_at?: unknown;
      fetched_at?: unknown;
    };
  } catch {
    return undefined;
  }
  const archivePath = join(directory, "cards.json");
  let contentSha256: string;
  try {
    contentSha256 = await sha256File(archivePath);
  } catch {
    return undefined;
  }
  const updatedAt = normalizedDate(meta?.updated_at);
  const retrievedAt = normalizedDate(meta?.fetched_at);
  if (!updatedAt || !retrievedAt) return undefined;
  return { archivePath, contentSha256, updatedAt, retrievedAt };
}

/** Hash-check and read the card file, then derive; a failure never installs. */
export async function readCommanderScryfallProfile(input: {
  source: CommanderScryfallProfileSource;
  previous?: CommanderScryfallProfilePrevious | null;
  /** The reviewed Wizards restrictions; Scryfall legalities cannot express them. */
  conditionalRestrictions: readonly CommanderConditionalRestriction[];
  /** The active facts snapshot's exact Oracle identities; a banned name must match one. */
  oracleIdentities?: readonly { oracleId: string; name: string }[];
  signal?: AbortSignal;
}): Promise<CommanderScryfallProfileResult> {
  const { source } = input;
  try {
    if ((await sha256File(source.archivePath)) !== source.contentSha256) return failed("archive-hash-mismatch");
  } catch (error) {
    return ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")
      ? failed("archive-missing")
      : failed("archive-invalid");
  }
  let cards: unknown;
  try {
    cards = JSON.parse(await readFile(source.archivePath, "utf8"));
  } catch (error) {
    if (input.signal?.aborted) throw error;
    return failed("archive-invalid");
  }
  if (!Array.isArray(cards)) return failed("archive-invalid");
  const result = deriveCommanderScryfallProfile({
    cards,
    contentSha256: source.contentSha256,
    updatedAt: source.updatedAt,
    retrievedAt: source.retrievedAt,
    previous: input.previous,
    conditionalRestrictions: input.conditionalRestrictions,
    ...(input.oracleIdentities === undefined ? {} : { oracleIdentities: input.oracleIdentities }),
  });
  if (result.state !== "candidate") return result;
  try {
    if ((await sha256File(source.archivePath)) !== source.contentSha256) return failed("archive-hash-mismatch");
  } catch {
    return failed("archive-invalid");
  }
  return result;
}
