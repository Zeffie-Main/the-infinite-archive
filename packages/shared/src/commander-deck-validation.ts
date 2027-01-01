import { z } from "zod";
import { commanderPairingKind, type CommanderCardFacts } from "./commander-legality.js";
import { deckFormatSchema, deckVersionSchema, type DeckVersion } from "./decks.js";
import { nonEmptyTextSchema, oracleIdSchema } from "./values.js";

export const commanderDeckValidationStateSchema = z.enum(["in-progress", "valid", "invalid", "unknown"]);

export const commanderDeckValidationIssueSchema = z.enum([
  "count-under",
  "count-over",
  "commander-missing",
  "commander-shape",
  "identity-unknown",
  "card-facts-missing",
  "copy-facts-unknown",
  "duplicate-name",
  "commander-color-unknown",
  "card-color-unknown",
  "off-color",
]);

export const commanderDeckValidationResultSchema = z
  .object({
    schemaVersion: z.literal(1),
    state: commanderDeckValidationStateSchema,
    format: deckFormatSchema,
    playableQuantity: z.number().int().nonnegative(),
    requiredPlayableQuantity: z.literal(100).optional(),
    issues: z.array(commanderDeckValidationIssueSchema),
    issueOracleIds: z.partialRecord(commanderDeckValidationIssueSchema, z.array(oracleIdSchema)).optional(),
  })
  .strict()
  .refine((result) =>
    result.format !== "commander-paper-multiplayer"
      ? result.requiredPlayableQuantity === undefined &&
        result.state === "unknown" &&
        result.issues.every((issue) => issue === "identity-unknown" || issue === "card-facts-missing")
      : result.requiredPlayableQuantity === 100,
  );

export type CommanderDeckValidationState = z.infer<typeof commanderDeckValidationStateSchema>;
export type CommanderDeckValidationIssue = z.infer<typeof commanderDeckValidationIssueSchema>;
export type CommanderDeckValidationResult = z.infer<typeof commanderDeckValidationResultSchema>;

// Advisory only: a single Commander whose sourced pairing facts allow a
// second Commander. It never changes the validation state or adds an issue.
export const commanderPartnerHintSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("partner") }).strict(),
  z
    .object({
      kind: z.literal("partner-keyed"),
      key: nonEmptyTextSchema.max(200),
      label: nonEmptyTextSchema.max(200).optional(),
    })
    .strict(),
  z.object({ kind: z.literal("partner-with"), partnerName: nonEmptyTextSchema.max(500) }).strict(),
  z.object({ kind: z.literal("friends-forever") }).strict(),
  z.object({ kind: z.literal("choose-a-background") }).strict(),
  z.object({ kind: z.literal("doctors-companion") }).strict(),
]);
export type CommanderPartnerHint = z.infer<typeof commanderPartnerHintSchema>;

const playableBoards = new Set(["commander", "mainboard"]);

/**
 * Evaluate the passive deck-construction signal used while building a deck.
 * This deliberately excludes banned lists, Commander eligibility,
 * Companion rules, effective dates, collection quantities, and allocation.
 */
export function evaluateCommanderDeckValidation(
  versionInput: DeckVersion,
  factsByOracleId: ReadonlyMap<string, CommanderCardFacts>,
): CommanderDeckValidationResult {
  const version = deckVersionSchema.parse(versionInput);
  const playable = version.entries.filter((entry) => playableBoards.has(entry.board));
  const playableQuantity = playable.reduce((sum, entry) => sum + entry.quantity, 0);
  // Other formats are judged by their rules profile alone, never by this Commander signal.
  if (version.format !== "commander-paper-multiplayer") {
    return commanderDeckValidationResultSchema.parse({
      schemaVersion: 1,
      state: "unknown",
      format: version.format,
      playableQuantity,
      issues: [
        ...(version.entries.some((entry) => entry.identity.state === "unknown") ? ["identity-unknown"] : []),
        ...(playable.some((entry) => entry.identity.state === "known" && !factsByOracleId.has(entry.identity.oracleId))
          ? ["card-facts-missing"]
          : []),
      ],
    });
  }
  const issues = new Set<CommanderDeckValidationIssue>();
  const issueOracleIds = new Map<CommanderDeckValidationIssue, string[]>();
  const noteCard = (issue: CommanderDeckValidationIssue, oracleId: string) => {
    const current = issueOracleIds.get(issue) ?? [];
    if (!current.includes(oracleId)) issueOracleIds.set(issue, [...current, oracleId]);
  };

  if (playableQuantity < 100) issues.add("count-under");
  if (playableQuantity > 100) issues.add("count-over");

  const commanders = playable.filter((entry) => entry.board === "commander");
  const commanderFacts = commanders.map((entry) =>
    entry.identity.state === "unknown" ? undefined : factsByOracleId.get(entry.identity.oracleId),
  );
  if (commanders.length === 0) issues.add("commander-missing");
  else if (commanders.length > 2 || commanders.some((entry) => entry.quantity !== 1)) issues.add("commander-shape");
  else if (commanders.length === 2) {
    const [left, right] = commanderFacts;
    if (left && right) {
      if (left.oracleId === right.oracleId) issues.add("commander-shape");
      else if (left.pairing.state !== "known" || right.pairing.state !== "known") issues.add("card-facts-missing");
      else if (!commanderPairingKind(left, right)) issues.add("commander-shape");
    }
  }

  const names = new Map<string, { quantity: number; facts: CommanderCardFacts }>();
  for (const entry of playable) {
    if (entry.identity.state === "unknown") {
      issues.add("identity-unknown");
      continue;
    }
    const facts = factsByOracleId.get(entry.identity.oracleId);
    if (!facts) {
      issues.add("card-facts-missing");
      noteCard("card-facts-missing", entry.identity.oracleId);
      continue;
    }
    const current = names.get(facts.englishName);
    names.set(facts.englishName, {
      quantity: (current?.quantity ?? 0) + entry.quantity,
      facts,
    });
  }

  for (const { quantity, facts } of names.values()) {
    if (facts.isBasicLand.state !== "known") {
      issues.add("copy-facts-unknown");
      continue;
    }
    if (facts.isBasicLand.value) continue;
    if (facts.copyLimit.state !== "known") {
      issues.add("copy-facts-unknown");
      continue;
    }
    const copyLimit = facts.copyLimit.value.kind === "default" ? 1 : facts.copyLimit.value.maximum;
    if (copyLimit !== null && quantity > copyLimit) {
      issues.add("duplicate-name");
      noteCard("duplicate-name", facts.oracleId);
    }
  }

  const validShape =
    (commanders.length === 1 || commanders.length === 2) && commanders.every((entry) => entry.quantity === 1);
  let commanderColors: ReadonlySet<string> | undefined;
  if (validShape) {
    if (commanderFacts.some((facts) => !facts || facts.colorIdentity.state !== "known")) {
      issues.add("commander-color-unknown");
    } else {
      commanderColors = new Set(
        commanderFacts.flatMap((facts) => (facts?.colorIdentity.state === "known" ? facts.colorIdentity.value : [])),
      );
    }
  }

  if (commanderColors) {
    for (const entry of playable) {
      if (entry.identity.state === "unknown") {
        issues.add("card-color-unknown");
        continue;
      }
      const facts = factsByOracleId.get(entry.identity.oracleId);
      if (!facts || facts.colorIdentity.state !== "known") {
        issues.add("card-color-unknown");
        continue;
      }
      if (facts.colorIdentity.value.some((color) => !commanderColors.has(color))) {
        issues.add("off-color");
        noteCard("off-color", entry.identity.oracleId);
      }
    }
  }

  const hardFailure = ["count-over", "commander-missing", "commander-shape", "duplicate-name", "off-color"].some(
    (issue) => issues.has(issue as CommanderDeckValidationIssue),
  );
  const uncertainty = [
    "identity-unknown",
    "card-facts-missing",
    "copy-facts-unknown",
    "commander-color-unknown",
    "card-color-unknown",
  ].some((issue) => issues.has(issue as CommanderDeckValidationIssue));
  // Adding cards cannot repair an unpaired or malformed Commander set, so it is reported even below 100 cards.
  const state: CommanderDeckValidationState =
    playableQuantity < 100 && !issues.has("commander-shape")
      ? "in-progress"
      : hardFailure
        ? "invalid"
        : uncertainty
          ? "unknown"
          : "valid";

  return commanderDeckValidationResultSchema.parse({
    schemaVersion: 1,
    state,
    format: version.format,
    playableQuantity,
    requiredPlayableQuantity: 100,
    issues: [...issues],
    ...(issueOracleIds.size === 0 ? {} : { issueOracleIds: Object.fromEntries(issueOracleIds) }),
  });
}

/**
 * Derive the advisory "you may pick a second Commander" hint from sourced
 * pairing facts. Only exactly one single-copy Commander qualifies; the
 * Background and Doctor markers describe the second Commander, not a chooser.
 */
export function commanderPartnerHint(
  version: DeckVersion,
  factsByOracleId: ReadonlyMap<string, CommanderCardFacts>,
): CommanderPartnerHint | undefined {
  if (version.format !== "commander-paper-multiplayer") return undefined;
  const commanders = version.entries.filter((entry) => entry.board === "commander");
  const [commander] = commanders;
  if (!commander || commanders.length !== 1 || commander.quantity !== 1) return undefined;
  const identity = commander.identity;
  if (identity.state !== "known") return undefined;
  const facts = factsByOracleId.get(identity.oracleId);
  if (!facts || facts.pairing.state !== "known") return undefined;
  for (const marker of facts.pairing.value) {
    switch (marker.kind) {
      case "partner":
        return { kind: "partner" };
      case "partner-keyed":
        return {
          kind: "partner-keyed",
          key: marker.key,
          ...(marker.label === undefined ? {} : { label: marker.label }),
        };
      case "partner-with":
        return { kind: "partner-with", partnerName: marker.targetEnglishName };
      case "friends-forever":
        return { kind: "friends-forever" };
      case "choose-a-background":
        return { kind: "choose-a-background" };
      case "doctors-companion":
        return { kind: "doctors-companion" };
      default:
        continue;
    }
  }
  return undefined;
}
