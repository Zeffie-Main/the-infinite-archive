import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  decideCommanderProfileActivation,
  type CommanderProfileActivationCandidate,
  type CommanderProfileActivationDecision,
  type CommanderProfileActivationInput,
} from "./commander-profile-activation.js";
import { commanderRulesProfileArtifactSchema } from "./commander-rules-profile-store.js";

const catalogA = "10000000-0000-4000-8000-000000000001";
const factsA = "10000000-0000-4000-8000-000000000002";
const factsB = "10000000-0000-4000-8000-000000000003";
const evaluatorVersion = "commander-legality-v1";
const today = "2026-10-01";
const sourceKinds = ["commander-format-page", "rules-index", "comprehensive-rules", "banned-restricted-list"] as const;
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

function artifact(effectiveDate: string, options: { stamp?: string; banned?: string[] } = {}) {
  const stamp = options.stamp ?? "reviewed-1";
  return commanderRulesProfileArtifactSchema.parse({
    schemaVersion: 1,
    profileId: "commander-reviewed-v1",
    format: "commander-paper-multiplayer",
    effectiveDate,
    updatePolicy: "new-profile-on-source-change",
    sources: sourceKinds.map((kind) => ({
      kind,
      url: `https://magic.wizards.com/en/${kind}`,
      retrievedAt: `${effectiveDate}T12:00:00.000Z`,
      declaredEffectiveDate: effectiveDate,
      contentSha256: sha256(`${kind}:${stamp}`),
    })),
    bannedEnglishNames: options.banned ?? ["Banned One"],
    conditionalRestrictions: [],
  });
}

function candidate(
  effectiveDate: string,
  options: { stamp?: string; banned?: string[]; facts?: string | null } = {},
): CommanderProfileActivationCandidate {
  const { facts = factsA, ...artifactOptions } = options;
  return {
    artifact: artifact(effectiveDate, artifactOptions),
    catalogSourceSnapshotId: catalogA,
    factsSourceSnapshotId: facts,
    evaluatorVersion,
  };
}

const headFor = (
  effectiveDate: string,
  options: { stamp?: string; banned?: string[]; facts?: string | null } = {},
) => ({
  editionId: "commander-installed-v1",
  ...candidate(effectiveDate, options),
});

function activationInput(overrides: Partial<CommanderProfileActivationInput> = {}): CommanderProfileActivationInput {
  return {
    candidates: [candidate("2026-09-25")],
    head: null,
    currentPins: { catalogSourceSnapshotId: catalogA, factsSourceSnapshotId: factsA, evaluatorVersion },
    today,
    lastAcceptedObservationDate: null,
    ...overrides,
  };
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

const identical = candidate("2026-09-25");
const conflicting = [
  candidate("2026-09-25", { banned: ["Banned One"] }),
  candidate("2026-09-25", { banned: ["Banned Two"] }),
];

interface ActivationRow {
  name: string;
  input: CommanderProfileActivationInput;
  expected: Record<string, unknown>;
  check?: (decision: CommanderProfileActivationDecision, input: CommanderProfileActivationInput) => void;
}

const rows: ActivationRow[] = [
  {
    name: "installs the newest eligible candidate with no installed head",
    input: activationInput({ candidates: [candidate("2026-09-01"), candidate("2026-09-25")] }),
    expected: { decision: "install", effectiveDate: "2026-09-25" },
    check: (decision) => {
      if (decision.decision !== "install") return;
      expect(decision.editionId).toMatch(/^commander-auto-v1-[0-9a-f]{64}$/);
      expect(decision.editionId).toHaveLength(82);
      expect(decision.editionId.length).toBeLessThanOrEqual(100);
    },
  },
  {
    name: "keeps a future candidate pending until its UTC date",
    input: activationInput({ candidates: [candidate("2026-10-08")] }),
    expected: { decision: "pending", effectiveDate: "2026-10-08" },
    check: (decision) => {
      if (decision.decision !== "pending") return;
      expect(decision.editionId).toMatch(/^commander-auto-v1-[0-9a-f]{64}$/);
    },
  },
  {
    name: "reports an invalid host date with a clock reason",
    input: activationInput({ today: "not-a-date" }),
    expected: { decision: "clock-invalid", reason: "invalid-date" },
  },
  {
    name: "installs a candidate whose effective date is today",
    input: activationInput({ candidates: [candidate(today)] }),
    expected: { decision: "install", effectiveDate: today },
  },
  {
    name: "accepts a clock equal to the last accepted observation date",
    input: activationInput({ lastAcceptedObservationDate: today }),
    expected: { decision: "install", effectiveDate: "2026-09-25" },
  },
  {
    name: "reports an invalid last accepted observation date with a clock reason",
    input: activationInput({ lastAcceptedObservationDate: "not-a-date" }),
    expected: { decision: "clock-invalid", reason: "invalid-date" },
  },
  {
    name: "refuses a backward clock against the last accepted observation",
    input: activationInput({ lastAcceptedObservationDate: "2026-10-02" }),
    expected: { decision: "clock-invalid", reason: "backward-clock" },
  },
  {
    name: "never downgrades to an older effective date",
    input: activationInput({ head: headFor("2026-09-25"), candidates: [candidate("2026-09-01")] }),
    expected: { decision: "older", effectiveDate: "2026-09-01" },
  },
  {
    name: "returns a no-op for identical input",
    input: activationInput({ head: { editionId: "commander-2026-09-25-v1", ...identical }, candidates: [identical] }),
    expected: { decision: "no-op", editionId: "commander-2026-09-25-v1", effectiveDate: "2026-09-25" },
  },
  {
    name: "installs a new edition when only the facts pin changed",
    input: activationInput({
      head: headFor("2026-09-25"),
      candidates: [candidate("2026-09-25", { facts: factsB })],
      currentPins: { catalogSourceSnapshotId: catalogA, factsSourceSnapshotId: factsB, evaluatorVersion },
    }),
    expected: { decision: "install", effectiveDate: "2026-09-25" },
    check: (decision) => {
      const prior = decideCommanderProfileActivation(activationInput({ candidates: [candidate("2026-09-25")] }));
      expect(prior.decision).toBe("install");
      if (decision.decision !== "install" || prior.decision !== "install") return;
      expect(decision.editionId).not.toBe(prior.editionId);
    },
  },
  {
    name: "installs a new edition when the official source changed",
    input: activationInput({
      head: headFor("2026-09-25"),
      candidates: [candidate("2026-09-30", { stamp: "reviewed-2", banned: ["Banned One", "Banned Two"] })],
    }),
    expected: { decision: "install", effectiveDate: "2026-09-30" },
  },
  {
    name: "refuses conflicting latest same-date candidates as ambiguous, never ordered",
    input: activationInput({ candidates: conflicting }),
    expected: { decision: "ambiguous", effectiveDate: "2026-09-25" },
    check: (decision, input) => {
      if (decision.decision !== "ambiguous") return;
      expect(decision.fingerprints).toHaveLength(2);
      expect([...decision.fingerprints].sort()).toEqual(decision.fingerprints);
      expect("editionId" in decision).toBe(false);
      const reversed = decideCommanderProfileActivation({ ...input, candidates: [...input.candidates].reverse() });
      expect(reversed).toEqual(decision);
    },
  },
  {
    name: "refuses a same-date installed head that conflicts with the candidate",
    input: activationInput({
      head: headFor("2026-09-25"),
      candidates: [candidate("2026-09-25", { stamp: "reviewed-2", banned: ["Banned Two"] })],
    }),
    expected: { decision: "ambiguous", effectiveDate: "2026-09-25" },
  },
  {
    name: "refuses conflicting same-date future candidates as ambiguous",
    input: activationInput({
      candidates: [
        candidate("2026-10-08", { banned: ["Banned One"] }),
        candidate("2026-10-08", { banned: ["Banned Two"] }),
      ],
    }),
    expected: { decision: "ambiguous", effectiveDate: "2026-10-08" },
  },
  {
    name: "refuses an unparseable installed head",
    input: activationInput({ head: { ...headFor("2026-09-25"), artifact: { schemaVersion: 1 } } }),
    expected: { decision: "refuse", reason: "head-invalid" },
  },
  {
    name: "refuses an over-long installed edition ID instead of throwing",
    input: activationInput({ head: { editionId: "e".repeat(101), ...identical } }),
    expected: { decision: "refuse", reason: "input-invalid" },
  },
  {
    name: "refuses more than 100 candidates instead of throwing",
    input: activationInput({ candidates: Array.from({ length: 101 }, () => identical) }),
    expected: { decision: "refuse", reason: "input-invalid" },
  },
  {
    name: "refuses malformed pins instead of throwing",
    input: activationInput({
      currentPins: { catalogSourceSnapshotId: "not-a-snapshot", factsSourceSnapshotId: factsA, evaluatorVersion },
    }),
    expected: { decision: "refuse", reason: "input-invalid" },
  },
  {
    name: "refuses stale candidate pins",
    input: activationInput({
      candidates: [candidate("2026-09-25", { facts: factsA })],
      currentPins: { catalogSourceSnapshotId: catalogA, factsSourceSnapshotId: factsB, evaluatorVersion },
    }),
    expected: { decision: "refuse", reason: "stale-pins" },
  },
  {
    name: "refuses an unparseable candidate artifact",
    input: activationInput({ candidates: [{ ...candidate("2026-09-25"), artifact: { schemaVersion: 1 } }] }),
    expected: { decision: "refuse", reason: "candidate-invalid" },
  },
  {
    name: "refuses when no candidate exists",
    input: activationInput({ candidates: [] }),
    expected: { decision: "refuse", reason: "no-candidates" },
  },
  {
    name: "treats identical duplicate candidates as one edition",
    input: activationInput({ candidates: [identical, identical] }),
    expected: { decision: "install", effectiveDate: "2026-09-25" },
  },
];

describe("Commander profile activation policy", () => {
  it.each(rows)("$name", ({ input, expected, check }) => {
    const decision = decideCommanderProfileActivation(input);
    expect(decision).toMatchObject(expected);
    check?.(decision, input);
  });
});

describe("Commander profile activation edition identity", () => {
  it("derives the same edition ID for the same input and date", () => {
    const input = activationInput();
    const first = decideCommanderProfileActivation(input);
    const second = decideCommanderProfileActivation(input);
    expect(second).toEqual(first);
    if (first.decision !== "install" || second.decision !== "install") return;
    expect(second.editionId).toBe(first.editionId);
  });

  it("derives a different edition ID when the meaning changes", () => {
    const first = decideCommanderProfileActivation(
      activationInput({ candidates: [candidate("2026-09-25", { banned: ["Banned One"] })] }),
    );
    const second = decideCommanderProfileActivation(
      activationInput({ candidates: [candidate("2026-09-25", { banned: ["Banned One", "Banned Two"] })] }),
    );
    expect(first.decision).toBe("install");
    expect(second.decision).toBe("install");
    if (first.decision !== "install" || second.decision !== "install") return;
    expect(second.editionId).not.toBe(first.editionId);
  });

  it("derives a different edition ID when only a source's content hash changed", () => {
    const first = decideCommanderProfileActivation(activationInput({ candidates: [candidate("2026-09-25")] }));
    const second = decideCommanderProfileActivation(
      activationInput({ candidates: [candidate("2026-09-25", { stamp: "reviewed-2" })] }),
    );
    expect(first.decision).toBe("install");
    expect(second.decision).toBe("install");
    if (first.decision !== "install" || second.decision !== "install") return;
    expect(second.editionId).not.toBe(first.editionId);
  });

  it("ignores a later retrieval timestamp so a refetch is the same edition and a no-op", () => {
    const original = artifact("2026-09-25");
    const refetched = commanderRulesProfileArtifactSchema.parse({
      ...original,
      sources: original.sources.map((source) => ({ ...source, retrievedAt: "2026-09-27T08:00:00.000Z" })),
    });
    const first = decideCommanderProfileActivation(
      activationInput({ candidates: [{ ...candidate("2026-09-25"), artifact: original }] }),
    );
    const later = decideCommanderProfileActivation(
      activationInput({ candidates: [{ ...candidate("2026-09-25"), artifact: refetched }] }),
    );
    expect(first.decision).toBe("install");
    expect(later.decision).toBe("install");
    if (first.decision !== "install" || later.decision !== "install") return;
    expect(later.editionId).toBe(first.editionId);
    const noOp = decideCommanderProfileActivation(
      activationInput({
        head: { editionId: "installed-v1", ...candidate("2026-09-25") },
        candidates: [{ ...candidate("2026-09-25"), artifact: refetched }],
      }),
    );
    expect(noOp).toMatchObject({ decision: "no-op", editionId: "installed-v1" });
  });

  it("treats a version-2 artifact with the version-1 rules as the same edition, and other rules as different", () => {
    const original = artifact("2026-09-25");
    const rules = {
      deckSize: { state: "known", value: { exact: 100 } },
      copyLimit: { state: "known", value: 1 },
      sideboard: { state: "known", value: { kind: "not-allowed" } },
      commander: { state: "known", value: { required: true, min: 1, max: 2, colorIdentity: true } },
    };
    const decide = (changes: object) =>
      decideCommanderProfileActivation(
        activationInput({
          head: { editionId: "installed-v1", ...candidate("2026-09-25") },
          candidates: [
            {
              ...candidate("2026-09-25"),
              artifact: commanderRulesProfileArtifactSchema.parse({
                ...original,
                schemaVersion: 2,
                profileId: "commander-reviewed-v2",
                ...rules,
                ...changes,
              }),
            },
          ],
        }),
      );
    expect(decide({})).toMatchObject({ decision: "no-op", editionId: "installed-v1" });
    expect(decide({ copyLimit: { state: "known", value: 4 } }).decision).toBe("ambiguous");
  });

  it("canonicalizes conditional-restriction ordering", () => {
    const restrictions = [
      { englishName: "Lutri, the Spellchaser", restriction: "companion-only" as const },
      { englishName: "Yorion, Sky Nomad", restriction: "companion-only" as const },
    ];
    const base = commanderRulesProfileArtifactSchema.parse({
      ...artifact("2026-09-25"),
      conditionalRestrictions: restrictions,
    });
    const reversed = commanderRulesProfileArtifactSchema.parse({
      ...base,
      conditionalRestrictions: [...restrictions].reverse(),
    });
    const first = decideCommanderProfileActivation(
      activationInput({ candidates: [{ ...candidate("2026-09-25"), artifact: base }] }),
    );
    const second = decideCommanderProfileActivation(
      activationInput({ candidates: [{ ...candidate("2026-09-25"), artifact: reversed }] }),
    );
    expect(first.decision).toBe("install");
    expect(second.decision).toBe("install");
    if (first.decision !== "install" || second.decision !== "install") return;
    expect(second.editionId).toBe(first.editionId);
  });

  it("canonicalizes source and banned-list ordering", () => {
    const original = artifact("2026-09-25", { banned: ["Banned One", "Banned Two"] });
    const reordered = commanderRulesProfileArtifactSchema.parse({
      ...original,
      sources: [...original.sources].reverse(),
      bannedEnglishNames: [...original.bannedEnglishNames].reverse(),
    });
    const first = decideCommanderProfileActivation(
      activationInput({ candidates: [{ ...candidate("2026-09-25"), artifact: original }] }),
    );
    const second = decideCommanderProfileActivation(
      activationInput({ candidates: [{ ...candidate("2026-09-25"), artifact: reordered }] }),
    );
    expect(second).toEqual(first);
  });

  it("does not mutate its input", () => {
    const input = deepFreeze(activationInput({ candidates: conflicting }));
    const snapshot = structuredClone(input);
    expect(() => decideCommanderProfileActivation(input)).not.toThrow();
    expect(input).toEqual(snapshot);
  });
});
