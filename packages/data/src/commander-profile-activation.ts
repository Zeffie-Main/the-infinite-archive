import { createHash } from "node:crypto";
import { dateSchema, nonEmptyTextSchema, snapshotIdSchema } from "@mtg-tool/shared";
import { z } from "zod";
import {
  commanderRulesProfileArtifactSchema,
  hashCommanderRulesContent,
  type CommanderRulesProfileArtifact,
} from "./commander-rules-profile-store.js";

/** The program-owned prefix keeps a complete SHA-256 fingerprint inside the 100-character profile ID limit. */
const editionPrefix = "commander-auto-v1";

const pinsSchema = z.strictObject({
  catalogSourceSnapshotId: snapshotIdSchema,
  factsSourceSnapshotId: snapshotIdSchema.nullable(),
  evaluatorVersion: nonEmptyTextSchema.max(100),
});
const candidateSchema = pinsSchema.extend({ artifact: z.unknown() });
const headSchema = candidateSchema.extend({ editionId: nonEmptyTextSchema.max(100) });
const inputSchema = z.strictObject({
  candidates: z.array(candidateSchema).max(100),
  head: headSchema.nullable(),
  currentPins: pinsSchema,
  today: z.string(),
  lastAcceptedObservationDate: z.string().nullable(),
});

interface CommanderProfileActivationPins {
  readonly catalogSourceSnapshotId: string;
  readonly factsSourceSnapshotId: string | null;
  readonly evaluatorVersion: string;
}
export interface CommanderProfileActivationCandidate extends CommanderProfileActivationPins {
  readonly artifact: unknown;
}
interface CommanderProfileActivationHead extends CommanderProfileActivationCandidate {
  readonly editionId: string;
}
/** `today` and `lastAcceptedObservationDate` are host UTC calendar dates supplied by the caller. */
export interface CommanderProfileActivationInput {
  readonly candidates: readonly CommanderProfileActivationCandidate[];
  readonly head: CommanderProfileActivationHead | null;
  readonly currentPins: CommanderProfileActivationPins;
  readonly today: string;
  readonly lastAcceptedObservationDate: string | null;
}
type CommanderProfileActivationRefusal =
  | "no-candidates"
  | "candidate-invalid"
  | "head-invalid"
  | "stale-pins"
  | "input-invalid";

type SelectedEdition = {
  readonly decision: "install" | "no-op" | "pending" | "older";
  readonly editionId: string;
  readonly fingerprint: string;
  readonly effectiveDate: string;
};
export type CommanderProfileActivationDecision =
  | SelectedEdition
  | {
      readonly decision: "ambiguous";
      readonly effectiveDate: string;
      readonly fingerprints: readonly string[];
    }
  | {
      readonly decision: "clock-invalid";
      readonly reason: "invalid-date" | "backward-clock";
    }
  | { readonly decision: "refuse"; readonly reason: CommanderProfileActivationRefusal };

interface PreparedEdition {
  artifact: CommanderRulesProfileArtifact;
  pins: CommanderProfileActivationPins;
  rulesContentSha256: string;
  fingerprint: string;
  editionId: string;
}
const compareText = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);
/** `retrievedAt` is fetch provenance, not rules meaning: re-fetching identical bytes must keep the edition. */
const contentRetrievedAt = "1970-01-01T00:00:00Z";
/**
 * Rules content with identity removed and order-insensitive lists canonicalized, so a lost or reordered
 * source file is the same meaning while changed bytes are not.
 */
function rulesContentSha256(artifact: CommanderRulesProfileArtifact): string {
  return hashCommanderRulesContent({
    ...artifact,
    profileId: "content",
    sources: [...artifact.sources]
      .sort((left, right) => compareText(left.kind, right.kind))
      .map((source) => ({ ...source, retrievedAt: contentRetrievedAt })),
    bannedEnglishNames: [...artifact.bannedEnglishNames].sort(compareText),
    conditionalRestrictions: [...artifact.conditionalRestrictions].sort((left, right) =>
      compareText(left.englishName, right.englishName),
    ),
  });
}
function activationFingerprint(rulesContent: string, pins: CommanderProfileActivationPins): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        version: 1,
        rulesContentSha256: rulesContent,
        catalogSourceSnapshotId: pins.catalogSourceSnapshotId,
        factsSourceSnapshotId: pins.factsSourceSnapshotId,
        evaluatorVersion: pins.evaluatorVersion,
      }),
    )
    .digest("hex");
}
export function prepareCommanderProfileActivationEdition(
  input: CommanderProfileActivationCandidate,
): PreparedEdition | null {
  const artifact = commanderRulesProfileArtifactSchema.safeParse(input.artifact);
  if (!artifact.success) return null;
  const pins: CommanderProfileActivationPins = {
    catalogSourceSnapshotId: input.catalogSourceSnapshotId,
    factsSourceSnapshotId: input.factsSourceSnapshotId,
    evaluatorVersion: input.evaluatorVersion,
  };
  const rulesContent = rulesContentSha256(artifact.data);
  const fingerprint = activationFingerprint(rulesContent, pins);
  return {
    artifact: artifact.data,
    pins,
    rulesContentSha256: rulesContent,
    fingerprint,
    editionId: `${editionPrefix}-${fingerprint}`,
  };
}
const samePins = (left: CommanderProfileActivationPins, right: CommanderProfileActivationPins): boolean =>
  left.catalogSourceSnapshotId === right.catalogSourceSnapshotId &&
  left.factsSourceSnapshotId === right.factsSourceSnapshotId &&
  left.evaluatorVersion === right.evaluatorVersion;
function selected(
  decision: SelectedEdition["decision"],
  edition: PreparedEdition,
  editionId = edition.editionId,
): SelectedEdition {
  return { decision, editionId, fingerprint: edition.fingerprint, effectiveDate: edition.artifact.effectiveDate };
}
function ambiguous(effectiveDate: string, fingerprints: readonly string[]): CommanderProfileActivationDecision {
  return { decision: "ambiguous", effectiveDate, fingerprints: [...new Set(fingerprints)].sort(compareText) };
}
function latest(editions: readonly PreparedEdition[]): PreparedEdition[] {
  const date = editions.reduce(
    (latestDate, edition) =>
      edition.artifact.effectiveDate > latestDate ? edition.artifact.effectiveDate : latestDate,
    editions[0]!.artifact.effectiveDate,
  );
  return editions.filter((edition) => edition.artifact.effectiveDate === date);
}
function earliest(editions: readonly PreparedEdition[]): PreparedEdition[] {
  const date = editions.reduce(
    (earliestDate, edition) =>
      edition.artifact.effectiveDate < earliestDate ? edition.artifact.effectiveDate : earliestDate,
    editions[0]!.artifact.effectiveDate,
  );
  return editions.filter((edition) => edition.artifact.effectiveDate === date);
}

/**
 * Chooses whether a prepared Commander rules candidate may move the installed head. Pure: it reads no
 * database, source, or clock, and writes nothing. Ambiguous same-date meaning is refused, never ordered.
 */
export function decideCommanderProfileActivation(
  input: CommanderProfileActivationInput,
): CommanderProfileActivationDecision {
  const parsed = inputSchema.safeParse(input);
  if (!parsed.success) return { decision: "refuse", reason: "input-invalid" };
  const today = dateSchema.safeParse(parsed.data.today);
  if (!today.success) return { decision: "clock-invalid", reason: "invalid-date" };
  if (parsed.data.lastAcceptedObservationDate !== null) {
    const lastAccepted = dateSchema.safeParse(parsed.data.lastAcceptedObservationDate);
    if (!lastAccepted.success) return { decision: "clock-invalid", reason: "invalid-date" };
    if (today.data < lastAccepted.data) return { decision: "clock-invalid", reason: "backward-clock" };
  }

  const head = parsed.data.head === null ? null : prepareCommanderProfileActivationEdition(parsed.data.head);
  if (parsed.data.head !== null && head === null) return { decision: "refuse", reason: "head-invalid" };
  const candidates: PreparedEdition[] = [];
  for (const candidate of parsed.data.candidates) {
    const edition = prepareCommanderProfileActivationEdition(candidate);
    if (edition === null) return { decision: "refuse", reason: "candidate-invalid" };
    candidates.push(edition);
  }
  if (candidates.some((candidate) => !samePins(candidate.pins, parsed.data.currentPins)))
    return { decision: "refuse", reason: "stale-pins" };

  const editions = [...new Map(candidates.map((edition) => [edition.fingerprint, edition])).values()];
  if (editions.length === 0) return { decision: "refuse", reason: "no-candidates" };

  const eligible = editions.filter((edition) => edition.artifact.effectiveDate <= today.data);
  if (eligible.length === 0) {
    const next = earliest(editions);
    if (next.length > 1)
      return ambiguous(
        next[0]!.artifact.effectiveDate,
        next.map((edition) => edition.fingerprint),
      );
    return selected("pending", next[0]!);
  }

  const latestEligible = latest(eligible);
  if (latestEligible.length > 1)
    return ambiguous(
      latestEligible[0]!.artifact.effectiveDate,
      latestEligible.map((edition) => edition.fingerprint),
    );
  const candidate = latestEligible[0]!;
  if (head === null) return selected("install", candidate);
  if (candidate.artifact.effectiveDate === head.artifact.effectiveDate) {
    if (parsed.data.head !== null && candidate.fingerprint === head.fingerprint)
      return selected("no-op", candidate, parsed.data.head.editionId);
    // A facts-only re-pin keeps the same official rules, so it is a new edition rather than a conflict.
    if (candidate.rulesContentSha256 === head.rulesContentSha256) return selected("install", candidate);
    return ambiguous(candidate.artifact.effectiveDate, [head.fingerprint, candidate.fingerprint]);
  }
  if (candidate.artifact.effectiveDate < head.artifact.effectiveDate) return selected("older", candidate);
  return selected("install", candidate);
}
