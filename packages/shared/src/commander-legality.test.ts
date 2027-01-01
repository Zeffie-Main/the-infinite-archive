import { describe, expect, it } from "vitest";
import {
  type CommanderCardFacts,
  type CommanderPairingMarker,
  type CommanderRulesProfile,
  type CardLegalities,
  commanderCardFactsSchema,
  commanderLegalityResultSchema,
  commanderRulesProfileSchema,
  evaluateCommanderLegality,
} from "./commander-legality.js";
import { type DeckPreferenceSnapshot, type DeckVersion, deckDocumentSchema } from "./decks.js";
import { neutralSocialPolicy } from "./social-policy.js";

const ids = {
  deck: "10000000-0000-4000-8000-000000000001",
  version: "20000000-0000-4000-8000-000000000001",
  commander: "40000000-0000-4000-8000-000000000001",
  plains: "40000000-0000-4000-8000-000000000002",
  spell: "40000000-0000-4000-8000-000000000003",
  secondCommander: "40000000-0000-4000-8000-000000000004",
  banned: "40000000-0000-4000-8000-000000000005",
  thirdCommander: "40000000-0000-4000-8000-000000000006",
  snapshot: "50000000-0000-4000-8000-000000000001",
} as const;

const unknown = { state: "unknown", reason: "not-provided" } as const;

const preferences: DeckPreferenceSnapshot = {
  schemaVersion: 1,
  budget: unknown,
  collectionMode: { state: "known", value: "unrestricted-catalog" },
  availability: { state: "known", value: "preserve-assembled" },
  strategy: unknown,
  normalizedStrategyTags: unknown,
  powerIntent: unknown,
  complexity: unknown,
  proxies: { state: "known", value: "disallow" },
  infiniteCombos: unknown,
  tutors: unknown,
  reservedList: unknown,
  protectedCards: [],
  dislikedCards: [],
  printingChoices: {
    gameMedium: "paper",
    preferredLanguages: { state: "known", value: ["en"] },
    allowedFinishes: unknown,
    conditions: unknown,
  },
  socialPolicy: neutralSocialPolicy(),
};

describe("rules profile source shapes", () => {
  const scryfall = {
    kind: "scryfall-oracle-cards" as const,
    url: "https://api.scryfall.com/bulk-data",
    retrievedAt: "2026-09-25T12:00:00.000Z",
    declaredEffectiveDate: "2026-09-25",
    contentSha256: "b".repeat(64),
  };
  it("accepts exactly one Scryfall bulk source", () => {
    expect(profile({ sources: [scryfall] }).sources).toEqual([scryfall]);
    expect(() => profile({ sources: [scryfall, scryfall] })).toThrow();
    expect(() => profile({ sources: [{ ...scryfall, declaredEffectiveDate: "2026-09-24" }] })).toThrow();
  });
  it("keeps the four Wizards sources strict", () => {
    expect(profile().sources).toHaveLength(4);
    expect(() => profile({ sources: profile().sources.slice(0, 3) })).toThrow();
    expect(() =>
      profile({
        sources: profile().sources.map((source, index) =>
          index === 0 ? { ...source, declaredEffectiveDate: "2026-09-24" } : source,
        ),
      }),
    ).toThrow();
  });
});

function profile(overrides: Partial<CommanderRulesProfile> = {}): CommanderRulesProfile {
  const sourceKinds = [
    "commander-format-page",
    "rules-index",
    "comprehensive-rules",
    "banned-restricted-list",
  ] as const;
  return commanderRulesProfileSchema.parse({
    schemaVersion: 1,
    profileId: "commander-2026-09-25-v1",
    format: "commander-paper-multiplayer",
    effectiveDate: "2026-09-25",
    updatePolicy: "new-profile-on-source-change",
    sources: sourceKinds.map((kind, index) => ({
      kind,
      url: `https://rules.example.test/${kind}`,
      retrievedAt: `2026-09-25T${String(12 + index).padStart(2, "0")}:00:00.000Z`,
      declaredEffectiveDate: "2026-09-25",
      contentSha256: "a".repeat(64),
    })),
    bannedOracleIds: { state: "known", value: [] },
    companionBannedOracleIds: { state: "known", value: [] },
    deckSize: { state: "known", value: { exact: 100 } },
    copyLimit: { state: "known", value: 1 },
    sideboard: { state: "known", value: { kind: "not-allowed" } },
    commander: { state: "known", value: { required: true, min: 1, max: 2, colorIdentity: true } },
    ...overrides,
  });
}

function facts(oracleId: string, englishName: string, overrides: Partial<CommanderCardFacts> = {}): CommanderCardFacts {
  return commanderCardFactsSchema.parse({
    schemaVersion: 1,
    oracleId,
    englishName,
    interchangeableNames: { state: "known", value: [englishName] },
    colorIdentity: { state: "known", value: [] },
    commanderEligibility: { state: "known", value: false },
    isBasicLand: { state: "known", value: false },
    basicLandTypes: { state: "known", value: [] },
    pairing: { state: "known", value: [] },
    copyLimit: { state: "known", value: { kind: "default" } },
    preGameChoice: { state: "known", value: "none" },
    companionPredicateInputs: {
      manaValue: { state: "known", value: 0 },
      manaCosts: { state: "known", value: [""] },
      typeLines: { state: "known", value: ["Sorcery"] },
      oracleTexts: { state: "known", value: [""] },
      companionCondition: { state: "known", value: null },
    },
    sourceSnapshotId: ids.snapshot,
    ...overrides,
  });
}

function entry(
  entryId: number,
  board: "commander" | "mainboard" | "sideboard" | "companion",
  oracleId: string,
  name: string,
  quantity = 1,
) {
  return {
    entryId: `30000000-0000-4000-8000-${String(entryId).padStart(12, "0")}`,
    board,
    quantity,
    name,
    identity: { state: "known" as const, oracleId },
    printing: { state: "unlocked" as const },
  };
}

function version(entries: DeckVersion["entries"]): DeckVersion {
  return deckDocumentSchema.parse({
    schemaVersion: 1,
    deckId: ids.deck,
    createdAt: "2026-09-25T12:00:00.000Z",
    version: {
      versionId: ids.version,
      revision: 1,
      previousVersionId: null,
      createdAt: "2026-09-25T12:00:00.000Z",
      title: "Synthetic Commander",
      format: "commander-paper-multiplayer",
      notes: "",
      preferences,
      entries,
    },
  }).version;
}

function companionInputs(
  options: {
    manaValue?: number;
    manaCost?: string;
    typeLine?: string;
    oracleText?: string;
    companionCondition?: string | null;
  } = {},
) {
  return {
    manaValue: { state: "known" as const, value: options.manaValue ?? 0 },
    manaCosts: { state: "known" as const, value: [options.manaCost ?? ""] },
    typeLines: { state: "known" as const, value: [options.typeLine ?? "Sorcery"] },
    oracleTexts: { state: "known" as const, value: [options.oracleText ?? ""] },
    companionCondition: {
      state: "known" as const,
      value: options.companionCondition ?? null,
    },
  };
}

const supportedCompanionConditions = {
  "Gyruda, Doom of Depths": "Your starting deck contains only cards with even mana values.",
  "Jegantha, the Wellspring":
    "No card in your starting deck has more than one of the same mana symbol in its mana cost.",
  "Kaheera, the Orphanguard":
    "Each creature card in your starting deck is a Cat, Elemental, Nightmare, Dinosaur, or Beast card.",
  "Keruga, the Macrosage": "Your starting deck contains only cards with mana value 3 or greater and land cards.",
  "Lurrus of the Dream-Den": "Each permanent card in your starting deck has mana value 2 or less.",
  "Lutri, the Spellchaser": "Each nonland card in your starting deck has a different name.",
  "Obosh, the Preypiercer": "Your starting deck contains only cards with odd mana values and land cards.",
  "Umori, the Collector": "Each nonland card in your starting deck shares a card type.",
  "Yorion, Sky Nomad": "Your starting deck contains at least twenty cards more than the minimum deck size.",
  "Zirda, the Dawnwaker": "Each permanent card in your starting deck has an activated ability.",
} as const;

function evaluateCompanionFixture(options: {
  name: keyof typeof supportedCompanionConditions;
  commanderInputs?: Parameters<typeof companionInputs>[0];
  mainboardInputs?: Parameters<typeof companionInputs>[0];
  mainboardName?: string;
  mainboardBasic?: boolean;
  profileOverrides?: Partial<CommanderRulesProfile>;
  companionCondition?: string | null;
  commanderColorIdentity?: Array<"W" | "U" | "B" | "R" | "G">;
  companionColorIdentity?: Array<"W" | "U" | "B" | "R" | "G">;
}) {
  const mainboardName = options.mainboardName ?? "Wastes";
  const mainboardBasic = options.mainboardBasic ?? true;
  const commander = facts(ids.commander, "Fixture Commander", {
    commanderEligibility: { state: "known", value: true },
    colorIdentity: { state: "known", value: options.commanderColorIdentity ?? [] },
    companionPredicateInputs: companionInputs({
      manaValue: 3,
      manaCost: "{2}{G}",
      typeLine: "Legendary Creature — Cat",
      oracleText: "{T}: Add {G}.",
      ...options.commanderInputs,
    }),
  });
  const mainboard = facts(ids.plains, mainboardName, {
    isBasicLand: { state: "known", value: mainboardBasic },
    basicLandTypes: { state: "known", value: mainboardBasic ? ["Wastes"] : [] },
    copyLimit: { state: "known", value: mainboardBasic ? { kind: "default" } : { kind: "explicit", maximum: 99 } },
    companionPredicateInputs: companionInputs({
      manaValue: 0,
      typeLine: mainboardBasic ? "Basic Land — Wastes" : "Creature — Cat",
      oracleText: "",
      ...options.mainboardInputs,
    }),
  });
  const companion = facts(ids.secondCommander, options.name, {
    colorIdentity: { state: "known", value: options.companionColorIdentity ?? [] },
    companionPredicateInputs: companionInputs({
      manaValue: 3,
      manaCost: "{2}{G}",
      typeLine: "Legendary Creature",
      oracleText: "Companion",
      companionCondition:
        options.companionCondition === undefined
          ? supportedCompanionConditions[options.name]
          : options.companionCondition,
    }),
  });
  return evaluateCommanderLegality(
    profile(options.profileOverrides),
    version([
      entry(1, "commander", ids.commander, "Fixture Commander"),
      entry(2, "mainboard", ids.plains, mainboardName, 99),
      entry(3, "companion", ids.secondCommander, options.name),
    ]),
    new Map([
      [ids.commander, commander],
      [ids.plains, mainboard],
      [ids.secondCommander, companion],
    ]),
    ids.snapshot,
  );
}

describe("P2-02 Commander legality contract", () => {
  it("requires all four pinned sources and one effective date", () => {
    const base = profile();
    expect(
      commanderRulesProfileSchema.safeParse({
        ...base,
        sources: base.sources.slice(0, 3),
      }).success,
    ).toBe(false);
    expect(
      commanderRulesProfileSchema.safeParse({
        ...base,
        sources: base.sources.map((source, index) =>
          index === 0 ? { ...source, declaredEffectiveDate: "2026-09-26" } : source,
        ),
      }).success,
    ).toBe(false);
  });

  it("takes a profile of any named format and refuses a malformed format or no format", () => {
    const accepts = (format: string) => commanderRulesProfileSchema.safeParse({ ...profile(), format }).success;
    for (const format of ["commander-paper-multiplayer", "standard-paper", "a".repeat(100)])
      expect(accepts(format), format).toBe(true);
    for (const format of ["", "Standard-paper", "a".repeat(101), "standard_paper", "standard\n", "no-format"])
      expect(accepts(format), JSON.stringify(format)).toBe(false);
  });

  it("allows a full-sized pinned banned list rather than a fixture-sized list", () => {
    const bannedOracleIds = Array.from(
      { length: 51 },
      (_, index) => `40000000-0000-4000-8000-${String(index + 10).padStart(12, "0")}`,
    );
    expect(
      commanderRulesProfileSchema.safeParse({
        ...profile(),
        bannedOracleIds: { state: "known", value: bannedOracleIds },
      }).success,
    ).toBe(true);
  });

  it("rejects malformed source-backed name metadata instead of normalizing it", () => {
    const result = commanderCardFactsSchema.safeParse({
      ...facts(ids.commander, "Fixture Commander"),
      interchangeableNames: { state: "known", value: ["fixture commander"] },
    });
    expect(result.success).toBe(false);
  });

  it("rejects malformed pairing metadata instead of guessing a target or variant", () => {
    expect(
      commanderCardFactsSchema.safeParse({
        ...facts(ids.commander, "Fixture Commander"),
        pairing: { state: "known", value: [{ kind: "partner-with", targetEnglishName: "" }] },
      }).success,
    ).toBe(false);
    expect(
      commanderCardFactsSchema.safeParse({
        ...facts(ids.commander, "Fixture Commander"),
        pairing: { state: "known", value: [{ kind: "partner-keyed", key: "" }] },
      }).success,
    ).toBe(false);
    expect(
      commanderCardFactsSchema.safeParse({
        ...facts(ids.commander, "Fixture Commander"),
        pairing: { state: "known", value: [{ kind: "friends-forever", key: "x" }] },
      }).success,
    ).toBe(false);
  });

  it("passes a complete single-Commander deck with basic-land duplicates", () => {
    const commander = facts(ids.commander, "Fixture Commander", {
      colorIdentity: { state: "known", value: ["W"] },
      commanderEligibility: { state: "known", value: true },
    });
    const plains = facts(ids.plains, "Plains", {
      colorIdentity: { state: "known", value: ["W"] },
      isBasicLand: { state: "known", value: true },
      basicLandTypes: { state: "known", value: ["Plains"] },
    });
    const result = evaluateCommanderLegality(
      profile(),
      version([
        entry(1, "commander", ids.commander, "Fixture Commander"),
        entry(2, "mainboard", ids.plains, "Plains", 99),
      ]),
      new Map([
        [ids.commander, commander],
        [ids.plains, plains],
      ]),
      ids.snapshot,
    );
    expect(result.state).toBe("legal");
    expect(result.catalogSnapshotId).toBe(ids.snapshot);
    expect(result.findings.every((finding) => finding.profileId === "commander-2026-09-25-v1")).toBe(true);
    expect(commanderLegalityResultSchema.safeParse(result).success).toBe(true);
  });

  it("honors an explicit source-backed copy limit", () => {
    const commander = facts(ids.commander, "Fixture Commander", {
      commanderEligibility: { state: "known", value: true },
    });
    const spell = facts(ids.spell, "Persistent Fixture", {
      copyLimit: { state: "known", value: { kind: "explicit", maximum: 99 } },
    });
    const result = evaluateCommanderLegality(
      profile(),
      version([
        entry(1, "commander", ids.commander, "Fixture Commander"),
        entry(2, "mainboard", ids.spell, "Persistent Fixture", 99),
      ]),
      new Map([
        [ids.commander, commander],
        [ids.spell, spell],
      ]),
      ids.snapshot,
    );
    expect(result.state).toBe("legal");
  });

  it("cannot pass legal with a required pre-game choice or mixed catalog snapshots", () => {
    const commander = facts(ids.commander, "Fixture Commander", {
      commanderEligibility: { state: "known", value: true },
      preGameChoice: { state: "known", value: "required" },
    });
    const plains = facts(ids.plains, "Plains", {
      isBasicLand: { state: "known", value: true },
      sourceSnapshotId: "50000000-0000-4000-8000-000000000002",
    });
    const result = evaluateCommanderLegality(
      profile(),
      version([
        entry(1, "commander", ids.commander, "Fixture Commander"),
        entry(2, "mainboard", ids.plains, "Plains", 99),
      ]),
      new Map([
        [ids.commander, commander],
        [ids.plains, plains],
      ]),
      ids.snapshot,
    );
    expect(result.state).toBe("unknown");
    expect(result.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ state: "unknown", reason: "catalog-snapshot-mismatch" }),
        expect.objectContaining({ state: "unknown", reason: "pre-game-choice-unknown", oracleId: ids.commander }),
      ]),
    );
  });

  it("does not treat an unavailable banned list as an empty banned list", () => {
    const commander = facts(ids.commander, "Fixture Commander", {
      colorIdentity: { state: "known", value: ["W"] },
      commanderEligibility: { state: "known", value: true },
    });
    const plains = facts(ids.plains, "Plains", {
      colorIdentity: { state: "known", value: ["W"] },
      isBasicLand: { state: "known", value: true },
      basicLandTypes: { state: "known", value: ["Plains"] },
    });
    const result = evaluateCommanderLegality(
      profile({ bannedOracleIds: { state: "unknown", reason: "not-in-source" } }),
      version([
        entry(1, "commander", ids.commander, "Fixture Commander"),
        entry(2, "mainboard", ids.plains, "Plains", 99),
      ]),
      new Map([
        [ids.commander, commander],
        [ids.plains, plains],
      ]),
      ids.snapshot,
    );
    expect(result.state).toBe("unknown");
    expect(result.findings).toEqual(
      expect.arrayContaining([expect.objectContaining({ state: "unknown", reason: "banned-list-unknown" })]),
    );
  });

  it("reports banned, duplicate, and off-color cards as illegal findings", () => {
    const commander = facts(ids.commander, "Fixture Commander", {
      colorIdentity: { state: "known", value: ["W"] },
      commanderEligibility: { state: "known", value: true },
    });
    const spell = facts(ids.spell, "Fixture Spell", {
      colorIdentity: { state: "known", value: ["U"] },
    });
    const result = evaluateCommanderLegality(
      profile({ bannedOracleIds: { state: "known", value: [ids.spell] } }),
      version([
        entry(1, "commander", ids.commander, "Fixture Commander"),
        entry(2, "mainboard", ids.spell, "Fixture Spell", 99),
      ]),
      new Map([
        [ids.commander, commander],
        [ids.spell, spell],
      ]),
      ids.snapshot,
    );
    expect(result.state).toBe("illegal");
    expect(result.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ state: "illegal", reason: "banned-card", oracleId: ids.spell }),
        expect.objectContaining({ state: "illegal", reason: "name-equivalence" }),
        expect.objectContaining({ state: "illegal", reason: "color-identity", oracleId: ids.spell }),
      ]),
    );
  });

  it("preserves UNKNOWN when a commander fact or identity is unresolved", () => {
    const commander = facts(ids.commander, "Fixture Commander", {
      commanderEligibility: { state: "unknown", reason: "not-in-source" },
      colorIdentity: { state: "unknown", reason: "not-in-source" },
    });
    const unresolvedEntry = {
      entryId: "30000000-0000-4000-8000-000000000002",
      board: "mainboard" as const,
      quantity: 99,
      name: "Unresolved card",
      identity: {
        state: "unknown" as const,
        unresolvedId: "60000000-0000-4000-8000-000000000001",
        reason: "unresolved" as const,
      },
      printing: { state: "unlocked" as const },
    };
    const result = evaluateCommanderLegality(
      profile(),
      version([entry(1, "commander", ids.commander, "Fixture Commander"), unresolvedEntry]),
      new Map([[ids.commander, commander]]),
      ids.snapshot,
    );
    expect(result.state).toBe("unknown");
    expect(result.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ state: "unknown", reason: "commander-eligibility", oracleId: ids.commander }),
        expect.objectContaining({ state: "unknown", reason: "color-identity-unknown", oracleId: ids.commander }),
        expect.objectContaining({ state: "unknown", reason: "card-facts-unknown" }),
      ]),
    );
  });

  it.each<{
    label: string;
    left: CommanderPairingMarker[];
    right: CommanderPairingMarker[];
    background?: boolean;
  }>([
    {
      label: "mutual partner",
      left: [{ kind: "partner" }],
      right: [{ kind: "partner" }],
    },
    {
      label: "exact reciprocal partner with",
      left: [{ kind: "partner-with", targetEnglishName: "Second Commander" }],
      right: [{ kind: "partner-with", targetEnglishName: "Fixture Commander" }],
    },
    {
      label: "matching keyed partner (Partner\u2014Survivors)",
      left: [{ kind: "partner-keyed", key: "survivors", label: "Survivors" }],
      right: [{ kind: "partner-keyed", key: "survivors", label: "survivors" }],
    },
    {
      label: "Friends forever",
      left: [{ kind: "friends-forever" }],
      right: [{ kind: "friends-forever" }],
    },
    {
      label: "choose a Background",
      left: [{ kind: "choose-a-background" }],
      right: [{ kind: "background" }],
      background: true,
    },
    {
      label: "Doctor's companion",
      left: [{ kind: "doctors-companion" }],
      right: [{ kind: "doctor" }],
    },
  ])("accepts $label and applies the commanders' combined color identity", ({ left, right, background }) => {
    const commander = facts(ids.commander, "Fixture Commander", {
      colorIdentity: { state: "known", value: ["W"] },
      commanderEligibility: { state: "known", value: true },
      pairing: { state: "known", value: left },
    });
    const secondCommander = facts(ids.secondCommander, "Second Commander", {
      colorIdentity: { state: "known", value: ["U"] },
      commanderEligibility: { state: "known", value: !background },
      pairing: { state: "known", value: right },
    });
    const spell = facts(ids.spell, "Two-color Fixture", {
      colorIdentity: { state: "known", value: ["W", "U"] },
      copyLimit: { state: "known", value: { kind: "explicit", maximum: 98 } },
    });
    const result = evaluateCommanderLegality(
      profile(),
      version([
        entry(1, "commander", ids.commander, "Fixture Commander"),
        entry(2, "commander", ids.secondCommander, "Second Commander"),
        entry(3, "mainboard", ids.spell, "Two-color Fixture", 98),
      ]),
      new Map([
        [ids.commander, commander],
        [ids.secondCommander, secondCommander],
        [ids.spell, spell],
      ]),
      ids.snapshot,
    );
    expect(result.state).toBe("legal");
    expect(result.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ state: "legal", reason: "commander-pairing" }),
        expect.objectContaining({ state: "legal", reason: "color-identity", oracleId: ids.spell }),
      ]),
    );
    if (background) {
      expect(result.findings).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ state: "legal", reason: "commander-eligibility", oracleId: ids.secondCommander }),
        ]),
      );
    }
  });

  it.each([
    {
      label: "one-sided partner",
      left: [{ kind: "partner" }] satisfies CommanderPairingMarker[],
      right: [] satisfies CommanderPairingMarker[],
    },
    {
      label: "mismatched partner-with target",
      left: [{ kind: "partner-with", targetEnglishName: "Second Commander" }] satisfies CommanderPairingMarker[],
      right: [{ kind: "partner-with", targetEnglishName: "Someone Else" }] satisfies CommanderPairingMarker[],
    },
    {
      label: "mismatched partner keys",
      left: [{ kind: "partner-keyed", key: "survivors", label: "Survivors" }] satisfies CommanderPairingMarker[],
      right: [{ kind: "partner-keyed", key: "father & son", label: "Survivors" }] satisfies CommanderPairingMarker[],
    },
    {
      label: "keyed partner with plain Partner",
      left: [{ kind: "partner-keyed", key: "survivors" }] satisfies CommanderPairingMarker[],
      right: [{ kind: "partner" }] satisfies CommanderPairingMarker[],
    },
    {
      label: "Friends forever with Partner",
      left: [{ kind: "friends-forever" }] satisfies CommanderPairingMarker[],
      right: [{ kind: "partner" }] satisfies CommanderPairingMarker[],
    },
    {
      label: "mixed partner variants",
      left: [{ kind: "partner" }] satisfies CommanderPairingMarker[],
      right: [{ kind: "background" }] satisfies CommanderPairingMarker[],
    },
  ])("rejects $label without applying a combined color identity", ({ left, right }) => {
    const result = evaluateCommanderLegality(
      profile(),
      version([
        entry(1, "commander", ids.commander, "Fixture Commander"),
        entry(2, "commander", ids.secondCommander, "Second Commander"),
        entry(3, "mainboard", ids.spell, "Two-color Fixture", 98),
      ]),
      new Map([
        [
          ids.commander,
          facts(ids.commander, "Fixture Commander", {
            colorIdentity: { state: "known", value: ["W"] },
            commanderEligibility: { state: "known", value: true },
            pairing: { state: "known", value: left },
          }),
        ],
        [
          ids.secondCommander,
          facts(ids.secondCommander, "Second Commander", {
            colorIdentity: { state: "known", value: ["U"] },
            commanderEligibility: { state: "known", value: true },
            pairing: { state: "known", value: right },
          }),
        ],
        [
          ids.spell,
          facts(ids.spell, "Two-color Fixture", {
            colorIdentity: { state: "known", value: ["W", "U"] },
            copyLimit: { state: "known", value: { kind: "explicit", maximum: 98 } },
          }),
        ],
      ]),
      ids.snapshot,
    );
    expect(result.state).toBe("illegal");
    expect(result.findings).toEqual(
      expect.arrayContaining([expect.objectContaining({ state: "illegal", reason: "commander-pairing" })]),
    );
    expect(
      result.findings.some(
        (finding) =>
          finding.oracleId === ids.spell &&
          (finding.reason === "color-identity" || finding.reason === "basic-land-mana"),
      ),
    ).toBe(false);
  });

  it.each([
    {
      state: "unknown" as const,
      pairing: { state: "unknown" as const, reason: "not-in-source" as const },
      reason: "commander-pairing-unknown" as const,
    },
    {
      state: "unsupported" as const,
      pairing: { state: "unsupported" as const, reason: "unmodeled-rule" as const },
      reason: "commander-pairing-unsupported" as const,
    },
  ])("preserves $state pairing metadata without applying combined colors", ({ state, pairing, reason }) => {
    const result = evaluateCommanderLegality(
      profile(),
      version([
        entry(1, "commander", ids.commander, "Fixture Commander"),
        entry(2, "commander", ids.secondCommander, "Second Commander"),
        entry(3, "mainboard", ids.spell, "Two-color Fixture", 98),
      ]),
      new Map([
        [
          ids.commander,
          facts(ids.commander, "Fixture Commander", {
            commanderEligibility: { state: "known", value: true },
            pairing,
          }),
        ],
        [
          ids.secondCommander,
          facts(ids.secondCommander, "Second Commander", {
            commanderEligibility: { state: "known", value: true },
            pairing: { state: "known", value: [{ kind: "partner" }] },
          }),
        ],
        [
          ids.spell,
          facts(ids.spell, "Two-color Fixture", {
            copyLimit: { state: "known", value: { kind: "explicit", maximum: 98 } },
          }),
        ],
      ]),
      ids.snapshot,
    );
    expect(result.state).toBe(state);
    expect(result.findings).toEqual(
      expect.arrayContaining([expect.objectContaining({ state, reason, oracleId: ids.commander })]),
    );
    expect(
      result.findings.some((finding) => finding.oracleId === ids.spell && finding.reason === "color-identity"),
    ).toBe(false);
  });

  it("rejects duplicate and more-than-two Commander identities", () => {
    const partner = facts(ids.commander, "Fixture Commander", {
      commanderEligibility: { state: "known", value: true },
      pairing: { state: "known", value: [{ kind: "partner" }] },
    });
    const duplicate = evaluateCommanderLegality(
      profile(),
      version([
        entry(1, "commander", ids.commander, "Fixture Commander"),
        entry(2, "commander", ids.commander, "Fixture Commander"),
        entry(3, "mainboard", ids.spell, "Fixture Spell", 98),
      ]),
      new Map([
        [ids.commander, partner],
        [
          ids.spell,
          facts(ids.spell, "Fixture Spell", {
            copyLimit: { state: "known", value: { kind: "explicit", maximum: 98 } },
          }),
        ],
      ]),
      ids.snapshot,
    );
    expect(duplicate.state).toBe("illegal");
    expect(duplicate.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ state: "illegal", reason: "commander-pairing", oracleId: ids.commander }),
      ]),
    );

    const three = evaluateCommanderLegality(
      profile(),
      version([
        entry(1, "commander", ids.commander, "Fixture Commander"),
        entry(2, "commander", ids.secondCommander, "Second Commander"),
        entry(3, "commander", ids.thirdCommander, "Third Commander"),
        entry(4, "mainboard", ids.spell, "Fixture Spell", 97),
      ]),
      new Map([
        [ids.commander, partner],
        [
          ids.secondCommander,
          facts(ids.secondCommander, "Second Commander", {
            commanderEligibility: { state: "known", value: true },
            pairing: { state: "known", value: [{ kind: "partner" }] },
          }),
        ],
        [
          ids.thirdCommander,
          facts(ids.thirdCommander, "Third Commander", {
            commanderEligibility: { state: "known", value: true },
            pairing: { state: "known", value: [{ kind: "partner" }] },
          }),
        ],
        [
          ids.spell,
          facts(ids.spell, "Fixture Spell", {
            copyLimit: { state: "known", value: { kind: "explicit", maximum: 97 } },
          }),
        ],
      ]),
      ids.snapshot,
    );
    expect(three.state).toBe("illegal");
    expect(three.findings).toEqual(
      expect.arrayContaining([expect.objectContaining({ state: "illegal", reason: "commander-count" })]),
    );
  });

  it.each([
    {
      name: "Gyruda, Doom of Depths" as const,
      valid: { commanderInputs: { manaValue: 4 } },
      invalid: { commanderInputs: { manaValue: 3 } },
    },
    {
      name: "Jegantha, the Wellspring" as const,
      valid: { commanderInputs: { manaCost: "{2}{G}" } },
      invalid: { commanderInputs: { manaCost: "{G}{G}" } },
    },
    {
      name: "Kaheera, the Orphanguard" as const,
      valid: { commanderInputs: { typeLine: "Legendary Creature — Cat" } },
      invalid: { commanderInputs: { typeLine: "Legendary Creature — Human" } },
    },
    {
      name: "Keruga, the Macrosage" as const,
      valid: { commanderInputs: { manaValue: 3 } },
      invalid: { commanderInputs: { manaValue: 2 } },
    },
    {
      name: "Lurrus of the Dream-Den" as const,
      valid: { commanderInputs: { manaValue: 2 } },
      invalid: { commanderInputs: { manaValue: 3 } },
    },
    {
      name: "Obosh, the Preypiercer" as const,
      valid: { commanderInputs: { manaValue: 3 } },
      invalid: { commanderInputs: { manaValue: 2 } },
    },
    {
      name: "Umori, the Collector" as const,
      valid: {
        mainboardBasic: false,
        mainboardName: "Fixture Beast",
        mainboardInputs: { typeLine: "Creature — Beast", manaValue: 2 },
      },
      invalid: {
        mainboardBasic: false,
        mainboardName: "Fixture Sorcery",
        mainboardInputs: { typeLine: "Sorcery", manaValue: 2 },
      },
    },
    {
      name: "Zirda, the Dawnwaker" as const,
      valid: { commanderInputs: { oracleText: "{T}: Add {G}." } },
      invalid: { commanderInputs: { oracleText: "Vigilance" } },
    },
  ])("evaluates passing and failing $name boundary decks", ({ name, valid, invalid }) => {
    const passing = evaluateCompanionFixture({ name, ...valid });
    expect(passing.state).toBe("legal");
    expect(passing.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ state: "legal", reason: "companion-condition", oracleId: ids.secondCommander }),
      ]),
    );

    const failing = evaluateCompanionFixture({ name, ...invalid });
    expect(failing.state).toBe("illegal");
    expect(failing.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ state: "illegal", reason: "companion-condition", oracleId: ids.secondCommander }),
      ]),
    );
  });

  it.each([
    { companionColors: ["U"] as const, expected: "legal" as const },
    { companionColors: ["W", "U"] as const, expected: "legal" as const },
    { companionColors: ["R"] as const, expected: "illegal" as const },
  ])(
    "checks a $companionColors Companion against both commanders of a legal partner pair",
    ({ companionColors, expected }) => {
      const partner = [{ kind: "partner" as const }];
      const commander = facts(ids.commander, "Fixture Commander", {
        colorIdentity: { state: "known", value: ["W"] },
        commanderEligibility: { state: "known", value: true },
        pairing: { state: "known", value: partner },
      });
      const secondCommander = facts(ids.secondCommander, "Second Commander", {
        colorIdentity: { state: "known", value: ["U"] },
        commanderEligibility: { state: "known", value: true },
        pairing: { state: "known", value: partner },
      });
      const companion = facts(ids.thirdCommander, "Fixture Companion", {
        colorIdentity: { state: "known", value: [...companionColors] },
        companionPredicateInputs: companionInputs({
          typeLine: "Legendary Creature",
          oracleText: "Companion",
          companionCondition: supportedCompanionConditions["Kaheera, the Orphanguard"],
        }),
      });
      const wastes = facts(ids.plains, "Wastes", {
        isBasicLand: { state: "known", value: true },
        basicLandTypes: { state: "known", value: ["Wastes"] },
        companionPredicateInputs: companionInputs({ typeLine: "Basic Land — Wastes" }),
      });
      const result = evaluateCommanderLegality(
        profile(),
        version([
          entry(1, "commander", ids.commander, "Fixture Commander"),
          entry(2, "commander", ids.secondCommander, "Second Commander"),
          entry(3, "mainboard", ids.plains, "Wastes", 98),
          entry(4, "companion", ids.thirdCommander, "Fixture Companion"),
        ]),
        new Map([
          [ids.commander, commander],
          [ids.secondCommander, secondCommander],
          [ids.thirdCommander, companion],
          [ids.plains, wastes],
        ]),
        ids.snapshot,
      );
      expect(result.findings).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ state: "legal", reason: "commander-pairing" }),
          expect.objectContaining({
            state: expected,
            reason: "companion-color-identity",
            oracleId: ids.thirdCommander,
          }),
        ]),
      );
    },
  );

  it("counts a changeling creature as every type for Kaheera but not a card that only grants changeling", () => {
    const withMainboardCreature = (oracleText: string) =>
      evaluateCompanionFixture({
        name: "Kaheera, the Orphanguard",
        mainboardBasic: false,
        mainboardName: "Fixture Shapeshifter",
        mainboardInputs: { typeLine: "Artifact Creature — Shapeshifter", manaValue: 2, oracleText },
      });
    expect(withMainboardCreature("Changeling (This card is every creature type.)").state).toBe("legal");
    expect(withMainboardCreature("Other creatures you control have changeling.").state).toBe("illegal");
  });

  it("rejects Yorion in exact-100 Commander and Lutri under the pinned companion-only prohibition", () => {
    const yorion = evaluateCompanionFixture({ name: "Yorion, Sky Nomad" });
    expect(yorion.state).toBe("illegal");
    expect(yorion.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ state: "illegal", reason: "companion-condition", oracleId: ids.secondCommander }),
      ]),
    );

    const lutri = evaluateCompanionFixture({
      name: "Lutri, the Spellchaser",
      profileOverrides: {
        companionBannedOracleIds: { state: "known", value: [ids.secondCommander] },
      },
    });
    expect(lutri.state).toBe("illegal");
    expect(lutri.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          state: "illegal",
          reason: "companion-profile-restriction",
          oracleId: ids.secondCommander,
        }),
        expect.objectContaining({ state: "legal", reason: "companion-condition", oracleId: ids.secondCommander }),
      ]),
    );
  });

  it("applies Lutri's different-name condition even when source-backed copy permission allows duplicates", () => {
    const result = evaluateCompanionFixture({
      name: "Lutri, the Spellchaser",
      mainboardBasic: false,
      mainboardName: "Persistent Fixture",
      mainboardInputs: { typeLine: "Sorcery", manaValue: 2 },
      profileOverrides: {
        companionBannedOracleIds: { state: "known", value: [ids.secondCommander] },
      },
    });
    expect(result.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ state: "illegal", reason: "companion-condition", oracleId: ids.secondCommander }),
      ]),
    );
  });

  it("enforces Companion outside-game name and color-identity restrictions without counting it toward 100", () => {
    const commander = facts(ids.commander, "Fixture Commander", {
      commanderEligibility: { state: "known", value: true },
      companionPredicateInputs: companionInputs({ manaValue: 4, typeLine: "Legendary Creature — Cat" }),
    });
    const gyruda = facts(ids.secondCommander, "Gyruda, Doom of Depths", {
      copyLimit: { state: "known", value: { kind: "explicit", maximum: 99 } },
      companionPredicateInputs: companionInputs({
        manaValue: 6,
        typeLine: "Legendary Creature — Demon Kraken",
        companionCondition: supportedCompanionConditions["Gyruda, Doom of Depths"],
      }),
    });
    const nameConflict = evaluateCommanderLegality(
      profile(),
      version([
        entry(1, "commander", ids.commander, "Fixture Commander"),
        entry(2, "mainboard", ids.secondCommander, "Gyruda, Doom of Depths", 99),
        entry(3, "companion", ids.secondCommander, "Gyruda, Doom of Depths"),
      ]),
      new Map([
        [ids.commander, commander],
        [ids.secondCommander, gyruda],
      ]),
      ids.snapshot,
    );
    expect(nameConflict.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ state: "illegal", reason: "companion-name-conflict", oracleId: ids.secondCommander }),
        expect.objectContaining({ state: "legal", reason: "deck-size" }),
      ]),
    );

    const offColor = evaluateCompanionFixture({
      name: "Gyruda, Doom of Depths",
      commanderInputs: { manaValue: 4 },
      commanderColorIdentity: ["W"],
      companionColorIdentity: ["U"],
    });
    expect(offColor.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          state: "illegal",
          reason: "companion-color-identity",
          oracleId: ids.secondCommander,
        }),
      ]),
    );
  });

  it("validates zero/one/multiple Companion shape and rejects a non-Companion identity", () => {
    const commander = facts(ids.commander, "Fixture Commander", {
      commanderEligibility: { state: "known", value: true },
    });
    const spell = facts(ids.spell, "Fixture Spell", {
      copyLimit: { state: "known", value: { kind: "explicit", maximum: 99 } },
    });
    const noCompanion = evaluateCommanderLegality(
      profile(),
      version([
        entry(1, "commander", ids.commander, "Fixture Commander"),
        entry(2, "mainboard", ids.spell, "Fixture Spell", 99),
      ]),
      new Map([
        [ids.commander, commander],
        [ids.spell, spell],
      ]),
      ids.snapshot,
    );
    expect(noCompanion.findings).toEqual(
      expect.arrayContaining([expect.objectContaining({ state: "legal", reason: "companion-count" })]),
    );

    const wrongIdentity = evaluateCommanderLegality(
      profile(),
      version([
        entry(1, "commander", ids.commander, "Fixture Commander"),
        entry(2, "mainboard", ids.spell, "Fixture Spell", 99),
        entry(3, "companion", ids.secondCommander, "Not a Companion"),
      ]),
      new Map([
        [ids.commander, commander],
        [ids.spell, spell],
        [ids.secondCommander, facts(ids.secondCommander, "Not a Companion")],
      ]),
      ids.snapshot,
    );
    expect(wrongIdentity.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ state: "illegal", reason: "companion-identity", oracleId: ids.secondCommander }),
      ]),
    );

    const twoCompanions = evaluateCommanderLegality(
      profile(),
      version([
        entry(1, "commander", ids.commander, "Fixture Commander"),
        entry(2, "mainboard", ids.spell, "Fixture Spell", 99),
        entry(3, "companion", ids.secondCommander, "First Companion"),
        entry(4, "companion", ids.banned, "Second Companion"),
      ]),
      new Map([
        [ids.commander, commander],
        [ids.spell, spell],
      ]),
      ids.snapshot,
    );
    expect(twoCompanions.findings).toEqual(
      expect.arrayContaining([expect.objectContaining({ state: "illegal", reason: "companion-count" })]),
    );
  });

  it("preserves exact unknown and unsupported Companion predicate findings", () => {
    const unknownFacts = facts(ids.commander, "Fixture Commander", {
      commanderEligibility: { state: "known", value: true },
      companionPredicateInputs: {
        ...companionInputs({ manaValue: 4, typeLine: "Legendary Creature — Cat" }),
        manaValue: { state: "unknown", reason: "not-in-source", detail: "Mana value is absent." },
      },
    });
    const reevaluated = evaluateCommanderLegality(
      profile(),
      version([
        entry(1, "commander", ids.commander, "Fixture Commander"),
        entry(2, "mainboard", ids.plains, "Wastes", 99),
        entry(3, "companion", ids.secondCommander, "Gyruda, Doom of Depths"),
      ]),
      new Map([
        [ids.commander, unknownFacts],
        [
          ids.plains,
          facts(ids.plains, "Wastes", {
            isBasicLand: { state: "known", value: true },
            basicLandTypes: { state: "known", value: ["Wastes"] },
            companionPredicateInputs: companionInputs({ typeLine: "Basic Land — Wastes" }),
          }),
        ],
        [
          ids.secondCommander,
          facts(ids.secondCommander, "Gyruda, Doom of Depths", {
            companionPredicateInputs: companionInputs({
              companionCondition: supportedCompanionConditions["Gyruda, Doom of Depths"],
            }),
          }),
        ],
      ]),
      ids.snapshot,
    );
    expect(reevaluated.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          state: "unknown",
          reason: "companion-condition-unknown",
          oracleId: ids.secondCommander,
        }),
      ]),
    );

    const unsupported = evaluateCompanionFixture({
      name: "Gyruda, Doom of Depths",
      commanderInputs: { manaValue: 4 },
      companionCondition: "Your starting deck contains only cards with prime mana values.",
    });
    expect(unsupported.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          state: "unsupported",
          reason: "companion-condition-unsupported",
          oracleId: ids.secondCommander,
        }),
      ]),
    );
  });
});

describe("P2-02.12 Commander legality acceptance corpus", () => {
  it.each([
    { playableCards: 99, mainboardQuantity: 98, expectedState: "illegal" as const },
    { playableCards: 100, mainboardQuantity: 99, expectedState: "legal" as const },
    { playableCards: 101, mainboardQuantity: 100, expectedState: "illegal" as const },
  ])("classifies the $playableCards-card boundary", ({ playableCards, mainboardQuantity, expectedState }) => {
    const commander = facts(ids.commander, "Fixture Commander", {
      commanderEligibility: { state: "known", value: true },
    });
    const wastes = facts(ids.plains, "Wastes", {
      isBasicLand: { state: "known", value: true },
      basicLandTypes: { state: "known", value: ["Wastes"] },
    });
    const result = evaluateCommanderLegality(
      profile(),
      version([
        entry(1, "commander", ids.commander, "Fixture Commander"),
        entry(2, "mainboard", ids.plains, "Wastes", mainboardQuantity),
      ]),
      new Map([
        [ids.commander, commander],
        [ids.plains, wastes],
      ]),
      ids.snapshot,
    );

    expect(result.state).toBe(expectedState);
    expect(result.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          state: expectedState,
          reason: "deck-size",
          detail:
            expectedState === "legal"
              ? "Commander and Mainboard contain exactly 100 cards."
              : `Commander and Mainboard contain ${playableCards} cards; expected 100.`,
        }),
      ]),
    );
  });

  it("reports a provable duplicate as illegal even when interchangeable-name metadata is unknown", () => {
    const commander = facts(ids.commander, "Fixture Commander", {
      commanderEligibility: { state: "known", value: true },
    });
    const wastes = facts(ids.plains, "Wastes", {
      isBasicLand: { state: "known", value: true },
      basicLandTypes: { state: "known", value: ["Wastes"] },
    });
    const spell = (quantity: number) =>
      evaluateCommanderLegality(
        profile(),
        version([
          entry(1, "commander", ids.commander, "Fixture Commander"),
          entry(2, "mainboard", ids.plains, "Wastes", 99 - quantity),
          entry(3, "mainboard", ids.spell, "Fixture Spell", quantity),
        ]),
        new Map([
          [ids.commander, commander],
          [ids.plains, wastes],
          [
            ids.spell,
            facts(ids.spell, "Fixture Spell", {
              interchangeableNames: { state: "unknown", reason: "not-in-source" },
            }),
          ],
        ]),
        ids.snapshot,
      );
    const duplicated = spell(2);
    expect(duplicated.state).toBe("illegal");
    expect(duplicated.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          state: "illegal",
          reason: "name-equivalence",
          detail: "Duplicate non-basic name: Fixture Spell",
        }),
      ]),
    );
    // One copy cannot be proven legal without the metadata, so it stays unknown.
    expect(spell(1).state).toBe("unknown");
  });

  it("lets a card with no copy limit appear any number of times", () => {
    const commander = facts(ids.commander, "Fixture Commander", {
      commanderEligibility: { state: "known", value: true },
    });
    const rats = facts(ids.spell, "Fixture Swarm", {
      copyLimit: { state: "known", value: { kind: "explicit", maximum: null } },
    });
    const result = evaluateCommanderLegality(
      profile(),
      version([
        entry(1, "commander", ids.commander, "Fixture Commander"),
        entry(2, "mainboard", ids.spell, "Fixture Swarm", 99),
      ]),
      new Map([
        [ids.commander, commander],
        [ids.spell, rats],
      ]),
      ids.snapshot,
    );
    expect(result.state).toBe("legal");
  });

  it("keeps a sideboard outside Commander legality and the 100-card count", () => {
    const commander = facts(ids.commander, "Fixture Commander", {
      commanderEligibility: { state: "known", value: true },
    });
    const wastes = facts(ids.plains, "Wastes", {
      isBasicLand: { state: "known", value: true },
      basicLandTypes: { state: "known", value: ["Wastes"] },
    });
    const spell = facts(ids.spell, "Fixture Spell");
    const offColor = facts(ids.banned, "Sideboard Fixture", { colorIdentity: { state: "known", value: ["U"] } });
    const factsByOracleId = new Map([
      [ids.commander, commander],
      [ids.plains, wastes],
      [ids.spell, spell],
      [ids.banned, offColor],
    ]);
    const base = [
      entry(1, "commander", ids.commander, "Fixture Commander"),
      entry(2, "mainboard", ids.plains, "Wastes", 98),
      entry(3, "mainboard", ids.spell, "Fixture Spell"),
    ];
    const sideboard = Array.from({ length: 15 }, (_, index) =>
      entry(100 + index, "sideboard", ids.banned, "Sideboard Fixture"),
    );
    const evaluate = (entries: DeckVersion["entries"], rulesProfile = profile()) =>
      evaluateCommanderLegality(rulesProfile, version(entries), factsByOracleId, ids.snapshot);

    expect(evaluate(base).state).toBe("legal");
    const withSideboard = evaluate([...base, ...sideboard]);
    expect(withSideboard.state).toBe("legal");
    expect(withSideboard.findings).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ reason: "sideboard-not-allowed" })]),
    );

    for (const board of ["considering", "maybeboard"] as const) {
      const result = evaluate([...base, { ...entry(300, "mainboard", ids.spell, "Fixture Spell"), board }]);
      expect(result.state).toBe("legal");
      expect(result.findings).toEqual(
        expect.arrayContaining([expect.objectContaining({ state: "legal", reason: "deck-size" })]),
      );
    }

    // Sideboard cards never fill the 100: 99 playable cards plus 15 sideboard cards is still illegal.
    const short = evaluate([
      entry(1, "commander", ids.commander, "Fixture Commander"),
      entry(2, "mainboard", ids.plains, "Wastes", 98),
      ...sideboard,
    ]);
    expect(short.state).toBe("illegal");
    expect(short.findings).toEqual(
      expect.arrayContaining([expect.objectContaining({ state: "illegal", reason: "deck-size" })]),
    );

    // Banned and off-colour sideboard cards are outside every check.
    expect(
      evaluate([...base, ...sideboard], profile({ bannedOracleIds: { state: "known", value: [ids.banned] } })).state,
    ).toBe("legal");

    // The same non-basic card on both boards is not a singleton violation either.
    const duplicate = evaluate([...base, entry(200, "sideboard", ids.spell, "Fixture Spell")]);
    expect(duplicate.state).toBe("legal");
    expect(duplicate.findings).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ state: "illegal", reason: "name-equivalence" })]),
    );
  });

  it("treats different Oracle identities with an official interchangeable name as one deck-construction name", () => {
    const sharedName = "Official Shared Name";
    const commander = facts(ids.commander, "Fixture Commander", {
      commanderEligibility: { state: "known", value: true },
    });
    const wastes = facts(ids.plains, "Wastes", {
      isBasicLand: { state: "known", value: true },
      basicLandTypes: { state: "known", value: ["Wastes"] },
    });
    const firstPrinting = facts(ids.spell, "First Fixture Name", {
      interchangeableNames: { state: "known", value: ["First Fixture Name", sharedName] },
    });
    const secondPrinting = facts(ids.banned, "Second Fixture Name", {
      interchangeableNames: { state: "known", value: ["Second Fixture Name", sharedName] },
    });
    const result = evaluateCommanderLegality(
      profile(),
      version([
        entry(1, "commander", ids.commander, "Fixture Commander"),
        entry(2, "mainboard", ids.plains, "Wastes", 97),
        entry(3, "mainboard", ids.spell, "First Fixture Name"),
        entry(4, "mainboard", ids.banned, "Second Fixture Name"),
      ]),
      new Map([
        [ids.commander, commander],
        [ids.plains, wastes],
        [ids.spell, firstPrinting],
        [ids.banned, secondPrinting],
      ]),
      ids.snapshot,
    );

    expect(result.state).toBe("illegal");
    expect(result.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          state: "illegal",
          reason: "name-equivalence",
          detail: "Duplicate non-basic name: First Fixture Name",
        }),
      ]),
    );
  });
});

describe("format rules read from the profile", () => {
  const wastes = facts(ids.plains, "Wastes", {
    isBasicLand: { state: "known", value: true },
    basicLandTypes: { state: "known", value: ["Wastes"] },
  });
  const commander = facts(ids.commander, "Fixture Commander", {
    commanderEligibility: { state: "known", value: true },
  });
  const spell = facts(ids.spell, "Fixture Spell", { colorIdentity: { state: "known", value: ["U"] } });
  const swarm = facts(ids.banned, "Fixture Swarm", {
    copyLimit: { state: "known", value: { kind: "explicit", maximum: null } },
  });
  /** A 60-card format with four copies, a 15-card sideboard and no commander. */
  const constructed: Partial<CommanderRulesProfile> = {
    deckSize: { state: "known", value: { min: 60, max: null } },
    copyLimit: { state: "known", value: 4 },
    sideboard: { state: "known", value: { kind: "allowed", maximum: 15 } },
    commander: undefined,
  };
  const evaluate = (entries: DeckVersion["entries"], overrides: Partial<CommanderRulesProfile>) =>
    evaluateCommanderLegality(
      profile(overrides),
      version(entries),
      new Map([wastes, commander, spell, swarm].map((card) => [card.oracleId, card])),
      ids.snapshot,
    );
  const lands = (quantity: number) => entry(1, "mainboard", ids.plains, "Wastes", quantity);
  const states = (result: ReturnType<typeof evaluate>) =>
    Object.fromEntries(result.findings.map((finding) => [finding.reason, finding.state]));

  it("reports an unknown deck size as unknown, never legal", () => {
    const deck = [entry(2, "commander", ids.commander, "Fixture Commander"), lands(99)];
    expect(evaluate(deck, {}).state).toBe("legal");
    const result = evaluate(deck, { deckSize: { state: "unknown", reason: "not-in-source" } });
    expect(result.state).toBe("unknown");
    expect(states(result)["deck-size"]).toBe("unknown");
    expect(result.deckSize).toEqual({ state: "unknown", reason: "not-in-source" });
  });

  it("applies the profile's copy limit to a default card and leaves an any-number card unbounded", () => {
    const four = evaluate([lands(56), entry(2, "mainboard", ids.spell, "Fixture Spell", 4)], constructed);
    expect(four.state).toBe("legal");
    const five = evaluate([lands(55), entry(2, "mainboard", ids.spell, "Fixture Spell", 5)], constructed);
    expect(five.state).toBe("illegal");
    expect(states(five)).toMatchObject({ "name-equivalence": "illegal", "deck-size": "legal" });
    expect(evaluate([entry(2, "mainboard", ids.banned, "Fixture Swarm", 60)], constructed).state).toBe("legal");

    // The sideboard shares the limit, and an unknown limit never passes.
    const split = [
      lands(57),
      entry(2, "mainboard", ids.spell, "Fixture Spell", 3),
      entry(3, "sideboard", ids.spell, "Fixture Spell", 2),
    ];
    expect(states(evaluate(split, constructed))["name-equivalence"]).toBe("illegal");
    expect(evaluate(split, { ...constructed, copyLimit: { state: "unknown", reason: "not-in-source" } }).state).toBe(
      "unknown",
    );
  });

  it("skips every commander check when the profile has no commander block, and still runs the others", () => {
    const result = evaluate([lands(56), entry(2, "mainboard", ids.spell, "Fixture Spell", 4)], constructed);
    expect(result.state).toBe("legal");
    expect(Object.keys(states(result)).filter((reason) => /^commander|color/.test(reason))).toEqual([]);

    const broken = evaluate(
      [
        lands(54),
        entry(2, "mainboard", ids.spell, "Fixture Spell", 5),
        entry(3, "sideboard", ids.banned, "Fixture Swarm", 16),
      ],
      constructed,
    );
    expect(states(broken)).toMatchObject({
      "deck-size": "illegal",
      "name-equivalence": "illegal",
      "sideboard-size": "illegal",
    });
  });

  it("reports an unknown commander or sideboard rule as unknown", () => {
    const deck = [entry(2, "commander", ids.commander, "Fixture Commander"), lands(99)];
    const missing = { state: "unknown", reason: "not-in-source" } as const;
    expect(states(evaluate(deck, { commander: missing }))["commander-count"]).toBe("unknown");
    expect(states(evaluate(deck, { sideboard: missing }))["sideboard-size"]).toBe("unknown");
  });

  it("leaves a rule the profile omits unknown and rejects malformed rules", () => {
    const { deckSize: _deckSize, ...silent } = profile();
    expect(commanderRulesProfileSchema.parse(silent).deckSize).toEqual({ state: "unknown", reason: "not-in-source" });

    const malformed: Array<Record<string, unknown>> = [
      { format: "" },
      { deckSize: { state: "known", value: { exact: -1 } } },
      { deckSize: { state: "known", value: 100 } },
      { deckSize: { state: "known", value: { min: 100, max: 60 } } },
      { deckSize: { state: "known" } },
      { copyLimit: { state: "known", value: 0 } },
      { copyLimit: { state: "known", value: "4" } },
      { copyLimit: { state: "known" } },
      { sideboard: { state: "known", value: { kind: "allowed", maximum: -1 } } },
    ];
    for (const rule of malformed) {
      expect(commanderRulesProfileSchema.safeParse({ ...profile(), ...rule }).success, JSON.stringify(rule)).toBe(
        false,
      );
    }
  });
});

describe("Modern rules", () => {
  const second = "40000000-0000-4000-8000-000000000007";
  const wastes = facts(ids.plains, "Wastes", { isBasicLand: { state: "known", value: true } });
  const spell = facts(ids.spell, "Fixture Spell", {
    interchangeableNames: { state: "unknown", reason: "not-in-source" },
  });
  const swarm = facts(ids.banned, "Fixture Swarm", {
    copyLimit: { state: "known", value: { kind: "explicit", maximum: null } },
  });
  const seven = facts(ids.commander, "Fixture Seven", {
    copyLimit: { state: "known", value: { kind: "explicit", maximum: 7 } },
  });
  const other = facts(second, "Fixture Other");
  const cards = [wastes, spell, swarm, seven, other];
  const modern = commanderRulesProfileSchema.parse({
    ...profile(),
    profileId: "modern-fixture",
    format: "modern-paper",
    sources: profile().sources.filter((source) => source.kind === "comprehensive-rules"),
    bannedOracleIds: { state: "unknown", reason: "not-in-source" },
    deckSize: { state: "known", value: { min: 60, max: null } },
    copyLimit: { state: "known", value: 4 },
    sideboard: { state: "known", value: { kind: "allowed", maximum: 15 } },
    commander: undefined,
  });
  const legal = cards.map((card): [string, string] => [card.oracleId, "legal"]);
  const check = (
    entries: DeckVersion["entries"],
    changed: Record<string, string> = {},
    legalities: Partial<CardLegalities> = {},
  ) =>
    evaluateCommanderLegality(
      modern,
      { ...version(entries), format: "modern-paper" },
      new Map(cards.map((card) => [card.oracleId, card])),
      ids.snapshot,
      undefined,
      { dataDate: "2026-12-20T10:00:00.000Z", values: new Map([...legal, ...Object.entries(changed)]), ...legalities },
    );
  const lands = (quantity: number) => entry(1, "mainboard", ids.plains, "Wastes", quantity);
  const problems = (result: ReturnType<typeof check>) =>
    result.findings.filter((finding) => finding.state !== "legal").map((finding) => [finding.reason, finding.detail]);

  it("needs 60 cards or more in the mainboard and states the card data's date", () => {
    expect(problems(check([lands(59)]))).toEqual([
      ["deck-size", "The mainboard contains 59 cards; expected at least 60."],
    ]);
    for (const quantity of [60, 61]) {
      expect(check([lands(quantity)])).toMatchObject({ state: "legal", cardDataDate: "2026-12-20" });
    }
  });

  it("allows 15 sideboard cards, and counts a companion as one of them", () => {
    const side = (quantity: number) => entry(2, "sideboard", ids.plains, "Wastes", quantity);
    expect(check([lands(60), side(15)]).state).toBe("legal");
    const sixteen = [["sideboard-size", "The sideboard contains 16 cards; at most 15 are allowed."]];
    expect(problems(check([lands(60), side(16)]))).toEqual(sixteen);
    expect(problems(check([lands(60), side(15), entry(3, "companion", second, "Fixture Other")]))).toEqual(
      expect.arrayContaining(sixteen),
    );
  });

  it("allows four copies over both boards, naming each card that has more", () => {
    const main = entry(2, "mainboard", ids.spell, "Fixture Spell", 3);
    const side = (quantity: number) => entry(3, "sideboard", ids.spell, "Fixture Spell", quantity);
    expect(check([lands(60), main, side(1)]).state).toBe("legal");
    expect(problems(check([lands(60), main, side(2), entry(4, "mainboard", second, "Fixture Other", 6)]))).toEqual([
      ["copy-limit", "5 copies of Fixture Spell; at most 4 are allowed."],
      ["copy-limit", "6 copies of Fixture Other; at most 4 are allowed."],
    ]);
    // A copy listed under the card's other printed name is still the same card.
    expect(problems(check([lands(60), main, entry(3, "mainboard", ids.spell, "Other Printed Name", 2)]))).toEqual([
      ["copy-limit", "5 copies of Fixture Spell; at most 4 are allowed."],
    ]);
  });

  it("lets basic lands and cards that say so pass the limit, up to their own maximum", () => {
    expect(check([entry(2, "mainboard", ids.banned, "Fixture Swarm", 60)]).state).toBe("legal");
    expect(check([lands(60), entry(2, "mainboard", ids.commander, "Fixture Seven", 7)]).state).toBe("legal");
    expect(problems(check([lands(60), entry(2, "mainboard", ids.commander, "Fixture Seven", 8)]))).toEqual([
      ["copy-limit", "8 copies of Fixture Seven; at most 7 are allowed."],
    ]);
  });

  it("tells a banned card from one that was never in Modern, on every checked board", () => {
    const deck = [
      lands(60),
      entry(2, "sideboard", ids.spell, "Fixture Spell"),
      entry(3, "mainboard", second, "Fixture Other"),
    ];
    const result = check(deck, { [ids.spell]: "banned", [second]: "not_legal" });
    expect(result.state).toBe("illegal");
    expect(problems(result)).toEqual([
      ["not-legal-in-format", "Fixture Other is not legal in Modern."],
      ["banned-card", "Fixture Spell is banned in Modern."],
    ]);
    const maybe = { ...entry(2, "mainboard", ids.spell, "Fixture Spell", 9), board: "maybeboard" as const };
    expect(check([lands(60), maybe], { [ids.spell]: "banned" }).state).toBe("legal");
  });

  it("never passes a card without a usable legality", () => {
    const deck = [lands(60), entry(2, "mainboard", ids.spell, "Fixture Spell")];
    for (const value of ["restricted", "surprise"]) expect(check(deck, { [ids.spell]: value }).state).toBe("unknown");
    expect(problems(check(deck, {}, { values: new Map([[ids.plains, "legal"]]) }))).toEqual([
      ["card-legality-unknown", "The installed card data does not say whether Fixture Spell is legal in Modern."],
    ]);
    expect(problems(check(deck, {}, { values: new Map() }))).toEqual([
      ["card-legality-unknown", "The installed card data does not say which cards are legal in Modern."],
    ]);
    const missing = "40000000-0000-4000-8000-000000000008";
    expect(check([lands(60), entry(2, "mainboard", missing, "No Facts")], { [missing]: "legal" }).state).toBe(
      "unknown",
    );
  });

  it("never mentions Commander, and Commander still needs its four sources", () => {
    const deck = [lands(60), entry(2, "companion", ids.spell, "Fixture Spell")];
    expect(JSON.stringify(check(deck).findings.map((finding) => finding.detail))).not.toMatch(/commander|color/iu);
    expect(commanderRulesProfileSchema.safeParse({ ...profile(), sources: modern.sources }).success).toBe(false);
    expect(commanderRulesProfileSchema.safeParse({ ...modern, sources: [] }).success).toBe(false);
  });
});
