import { describe, expect, it } from "vitest";
import {
  type CommanderPartnerHint,
  commanderDeckValidationResultSchema,
  commanderPartnerHint,
  evaluateCommanderDeckValidation,
} from "./commander-deck-validation.js";
import {
  type CommanderCardFacts,
  type CommanderPairingMarker,
  commanderCardFactsSchema,
} from "./commander-legality.js";
import { type DeckEntry, type DeckPreferenceSnapshot, deckVersionSchema } from "./decks.js";
import { neutralSocialPolicy } from "./social-policy.js";

const ids = {
  commander: "10000000-0000-4000-8000-000000000001",
  plains: "10000000-0000-4000-8000-000000000002",
  spell: "10000000-0000-4000-8000-000000000003",
  offColor: "10000000-0000-4000-8000-000000000004",
  partnerA: "10000000-0000-4000-8000-000000000005",
  partnerB: "10000000-0000-4000-8000-000000000006",
  snapshot: "20000000-0000-4000-8000-000000000001",
  version: "30000000-0000-4000-8000-000000000001",
} as const;
const unknownPreference = { state: "unknown", reason: "not-provided" } as const;
const known = <T>(value: T) => ({ state: "known" as const, value });

const preferences: DeckPreferenceSnapshot = {
  schemaVersion: 1,
  budget: unknownPreference,
  collectionMode: unknownPreference,
  availability: unknownPreference,
  strategy: unknownPreference,
  normalizedStrategyTags: unknownPreference,
  powerIntent: unknownPreference,
  complexity: unknownPreference,
  proxies: unknownPreference,
  infiniteCombos: unknownPreference,
  tutors: unknownPreference,
  reservedList: unknownPreference,
  protectedCards: [],
  dislikedCards: [],
  printingChoices: {
    gameMedium: "paper",
    preferredLanguages: unknownPreference,
    allowedFinishes: unknownPreference,
    conditions: unknownPreference,
  },
  socialPolicy: neutralSocialPolicy(),
};

function facts(oracleId: string, englishName: string, overrides: Partial<CommanderCardFacts> = {}): CommanderCardFacts {
  return commanderCardFactsSchema.parse({
    schemaVersion: 1,
    oracleId,
    englishName,
    interchangeableNames: known([englishName]),
    colorIdentity: known([]),
    commanderEligibility: known(false),
    isBasicLand: known(false),
    basicLandTypes: known([]),
    pairing: known([]),
    copyLimit: known({ kind: "default" }),
    preGameChoice: known("none"),
    companionPredicateInputs: {
      manaValue: known(0),
      manaCosts: known([""]),
      typeLines: known(["Sorcery"]),
      oracleTexts: known([""]),
      companionCondition: known(null),
    },
    sourceSnapshotId: ids.snapshot,
    ...overrides,
  });
}

const baseFacts = new Map([
  [ids.commander, facts(ids.commander, "Fixture Commander", { colorIdentity: known(["W"]) })],
  [ids.plains, facts(ids.plains, "Plains", { colorIdentity: known(["W"]), isBasicLand: known(true) })],
  [ids.spell, facts(ids.spell, "Fixture Spell", { colorIdentity: known(["W"]) })],
  [ids.offColor, facts(ids.offColor, "Off-color Spell", { colorIdentity: known(["U"]) })],
]);

function entry(index: number, board: DeckEntry["board"], oracleId: string, name: string, quantity = 1): DeckEntry {
  return {
    entryId: `40000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
    board,
    quantity,
    name,
    identity: { state: "known", oracleId },
    printing: { state: "unlocked" },
  };
}

function version(entries: DeckEntry[]) {
  return deckVersionSchema.parse({
    versionId: ids.version,
    revision: 1,
    previousVersionId: null,
    createdAt: "2026-09-27T12:00:00.000Z",
    title: "Passive validation fixture",
    format: "commander-paper-multiplayer",
    notes: "",
    preferences,
    entries,
  });
}

function evaluate(entries: DeckEntry[], facts = baseFacts) {
  return evaluateCommanderDeckValidation(version(entries), facts);
}

describe("passive Commander deck validation", () => {
  it("keeps incomplete decks in progress and rejects over-count decks", () => {
    expect(
      evaluate([
        entry(1, "commander", ids.commander, "Fixture Commander"),
        entry(2, "mainboard", ids.plains, "Plains", 98),
      ]),
    ).toMatchObject({ state: "in-progress", playableQuantity: 99, issues: ["count-under"] });
    expect(
      evaluate([
        entry(1, "commander", ids.commander, "Fixture Commander"),
        entry(2, "mainboard", ids.plains, "Plains", 100),
      ]),
    ).toMatchObject({ state: "invalid", playableQuantity: 101, issues: expect.arrayContaining(["count-over"]) });
  });

  it("requires one set Commander at the exact count", () => {
    expect(evaluate([entry(1, "mainboard", ids.plains, "Plains", 100)])).toMatchObject({
      state: "invalid",
      issues: expect.arrayContaining(["commander-missing"]),
    });
  });

  it("passes basic-land and explicit copy exceptions but rejects ordinary duplicates", () => {
    expect(
      evaluate([
        entry(1, "commander", ids.commander, "Fixture Commander"),
        entry(2, "mainboard", ids.plains, "Plains", 99),
      ]),
    ).toMatchObject({ state: "valid", playableQuantity: 100 });

    const fourCopyFacts = new Map(baseFacts);
    fourCopyFacts.set(
      ids.spell,
      facts(ids.spell, "Fixture Spell", {
        colorIdentity: known(["W"]),
        copyLimit: known({ kind: "explicit", maximum: 4 }),
      }),
    );
    expect(
      evaluate(
        [
          entry(1, "commander", ids.commander, "Fixture Commander"),
          entry(2, "mainboard", ids.spell, "Fixture Spell", 4),
          entry(3, "mainboard", ids.plains, "Plains", 95),
        ],
        fourCopyFacts,
      ),
    ).toMatchObject({ state: "valid" });
    expect(
      evaluate([
        entry(1, "commander", ids.commander, "Fixture Commander"),
        entry(2, "mainboard", ids.spell, "Fixture Spell", 2),
        entry(3, "mainboard", ids.plains, "Plains", 97),
      ]),
    ).toMatchObject({
      state: "invalid",
      issues: expect.arrayContaining(["duplicate-name"]),
      issueOracleIds: { "duplicate-name": [ids.spell] },
    });
  });

  it("keeps a flavor-named printing on the same Oracle singleton identity", () => {
    const flavorFacts = new Map(baseFacts);
    flavorFacts.set(
      ids.spell,
      facts(ids.spell, "The Great Henge", {
        colorIdentity: known(["W"]),
        copyLimit: known({ kind: "default" }),
      }),
    );

    expect(
      evaluate(
        [
          entry(1, "commander", ids.commander, "Fixture Commander"),
          entry(2, "mainboard", ids.spell, "The Great Henge"),
          entry(3, "mainboard", ids.spell, "The Banyan Tree"),
          entry(4, "mainboard", ids.plains, "Plains", 97),
        ],
        flavorFacts,
      ),
    ).toMatchObject({
      state: "invalid",
      issues: expect.arrayContaining(["duplicate-name"]),
      issueOracleIds: { "duplicate-name": [ids.spell] },
    });
  });

  it("rejects off-color cards and never promotes unknown facts to valid", () => {
    expect(
      evaluate([
        entry(1, "commander", ids.commander, "Fixture Commander"),
        entry(2, "mainboard", ids.offColor, "Off-color Spell"),
        entry(3, "mainboard", ids.plains, "Plains", 98),
      ]),
    ).toMatchObject({
      state: "invalid",
      issues: expect.arrayContaining(["off-color"]),
      issueOracleIds: { "off-color": [ids.offColor] },
    });

    const unknownFacts = new Map(baseFacts);
    unknownFacts.set(
      ids.spell,
      facts(ids.spell, "Fixture Spell", {
        colorIdentity: { state: "unknown", reason: "not-in-source" },
        copyLimit: { state: "unknown", reason: "not-in-source" },
      }),
    );
    expect(
      evaluate(
        [
          entry(1, "commander", ids.commander, "Fixture Commander"),
          entry(2, "mainboard", ids.spell, "Fixture Spell"),
          entry(3, "mainboard", ids.plains, "Plains", 98),
        ],
        unknownFacts,
      ),
    ).toMatchObject({
      state: "unknown",
      issues: expect.arrayContaining(["copy-facts-unknown", "card-color-unknown"]),
    });
  });

  it("names the card whose source facts are missing", () => {
    const missing = "10000000-0000-4000-8000-000000000007";
    expect(
      evaluate([
        entry(1, "commander", ids.commander, "Fixture Commander"),
        entry(2, "mainboard", missing, "Missing Fixture"),
        entry(3, "mainboard", ids.plains, "Plains", 98),
      ]),
    ).toMatchObject({
      state: "unknown",
      issues: expect.arrayContaining(["card-facts-missing"]),
      issueOracleIds: { "card-facts-missing": [missing] },
    });
  });

  it("omits card references for issues that name no card, and older results still parse", () => {
    const result = evaluate([entry(1, "mainboard", ids.plains, "Plains", 100)]);
    expect(result.issues).toContain("commander-missing");
    expect(result).not.toHaveProperty("issueOracleIds");
    expect(
      commanderDeckValidationResultSchema.parse({
        schemaVersion: 1,
        state: "invalid",
        format: "commander-paper-multiplayer",
        playableQuantity: 101,
        requiredPlayableQuantity: 100,
        issues: ["count-over"],
      }),
    ).not.toHaveProperty("issueOracleIds");
  });

  describe("two commanders", () => {
    const partner = [{ kind: "partner" }] as const;
    const pairFacts = new Map(baseFacts);
    pairFacts.set(
      ids.partnerA,
      facts(ids.partnerA, "Partner A", { colorIdentity: known(["W"]), pairing: known([...partner]) }),
    );
    pairFacts.set(
      ids.partnerB,
      facts(ids.partnerB, "Partner B", { colorIdentity: known(["U"]), pairing: known([...partner]) }),
    );
    const pair = [entry(1, "commander", ids.partnerA, "Partner A"), entry(2, "commander", ids.partnerB, "Partner B")];

    it("accepts a valid pair and uses the union of their colour identity", () => {
      expect(
        evaluate(
          [
            ...pair,
            entry(3, "mainboard", ids.plains, "Plains", 97),
            entry(4, "mainboard", ids.offColor, "Off-color Spell"),
          ],
          pairFacts,
        ),
      ).toMatchObject({ state: "valid", issues: [] });
    });

    it("still flags an off-colour card against the pair", () => {
      const red = new Map(pairFacts);
      red.set(ids.spell, facts(ids.spell, "Fixture Spell", { colorIdentity: known(["R"]) }));
      expect(
        evaluate(
          [...pair, entry(3, "mainboard", ids.plains, "Plains", 97), entry(4, "mainboard", ids.spell, "Fixture Spell")],
          red,
        ),
      ).toMatchObject({ state: "invalid", issues: ["off-color"] });
    });

    it("rejects a partner paired with a non-partner, three commanders and a doubled commander", () => {
      const rest = entry(9, "mainboard", ids.plains, "Plains", 98);
      expect(
        evaluate(
          [
            entry(1, "commander", ids.partnerA, "Partner A"),
            entry(2, "commander", ids.commander, "Fixture Commander"),
            rest,
          ],
          pairFacts,
        ),
      ).toMatchObject({ state: "invalid", issues: ["commander-shape"] });
      expect(
        evaluate(
          [
            ...pair,
            entry(3, "commander", ids.commander, "Fixture Commander"),
            entry(9, "mainboard", ids.plains, "Plains", 97),
          ],
          pairFacts,
        ),
      ).toMatchObject({ state: "invalid", issues: expect.arrayContaining(["commander-shape"]) });
      expect(
        evaluate(
          [
            entry(1, "commander", ids.partnerA, "Partner A", 2),
            entry(2, "commander", ids.partnerB, "Partner B"),
            entry(9, "mainboard", ids.plains, "Plains", 97),
          ],
          pairFacts,
        ),
      ).toMatchObject({ state: "invalid", issues: expect.arrayContaining(["commander-shape"]) });
    });

    it("reports an unpaired second Commander below 100 cards, but not a legal pair", () => {
      const unpaired = [
        entry(1, "commander", ids.partnerA, "Partner A"),
        entry(2, "commander", ids.commander, "Fixture Commander"),
      ];
      expect(evaluate(unpaired, pairFacts)).toMatchObject({
        state: "invalid",
        issues: expect.arrayContaining(["commander-shape"]),
      });
      expect(evaluate(pair, pairFacts)).toMatchObject({ state: "in-progress" });
      expect(evaluate([entry(1, "commander", ids.partnerA, "Partner A")], pairFacts)).toMatchObject({
        state: "in-progress",
      });
    });

    it("accepts Background and Doctor pairs, rejects one card twice", () => {
      const f = new Map(baseFacts);
      f.set(
        ids.partnerA,
        facts(ids.partnerA, "Chooser", {
          colorIdentity: known(["W"]),
          pairing: known([{ kind: "choose-a-background" }]),
        }),
      );
      f.set(
        ids.partnerB,
        facts(ids.partnerB, "Background", { colorIdentity: known(["U"]), pairing: known([{ kind: "background" }]) }),
      );
      const rest = entry(3, "mainboard", ids.plains, "Plains", 98);
      expect(evaluate([...pair, rest], f)).toMatchObject({ state: "valid" });
      f.set(
        ids.partnerA,
        facts(ids.partnerA, "Companion", {
          colorIdentity: known(["W"]),
          pairing: known([{ kind: "doctors-companion" }]),
        }),
      );
      f.set(
        ids.partnerB,
        facts(ids.partnerB, "The Doctor", { colorIdentity: known(["W"]), pairing: known([{ kind: "doctor" }]) }),
      );
      expect(evaluate([...pair, rest], f)).toMatchObject({ state: "valid" });
      expect(
        evaluate(
          [entry(1, "commander", ids.partnerA, "Companion"), entry(2, "commander", ids.partnerA, "Companion"), rest],
          f,
        ),
      ).toMatchObject({ state: "invalid", issues: expect.arrayContaining(["commander-shape"]) });
    });

    it("keeps unknown pairing facts unknown, not invalid", () => {
      const f = new Map(pairFacts);
      f.set(ids.partnerB, facts(ids.partnerB, "Partner B", { pairing: { state: "unknown", reason: "not-in-source" } }));
      expect(evaluate([...pair, entry(3, "mainboard", ids.plains, "Plains", 98)], f)).toMatchObject({
        state: "unknown",
      });
    });

    it("keeps a pair with unknown facts unknown, never valid", () => {
      const missing = new Map(pairFacts);
      missing.delete(ids.partnerB);
      expect(evaluate([...pair, entry(3, "mainboard", ids.plains, "Plains", 98)], missing)).toMatchObject({
        state: "unknown",
        issues: expect.arrayContaining(["card-facts-missing", "commander-color-unknown"]),
      });
    });
  });

  describe("advisory partner hint", () => {
    function hintFacts(pairing: CommanderCardFacts["pairing"]): Map<string, CommanderCardFacts> {
      const source = new Map(baseFacts);
      source.set(ids.commander, facts(ids.commander, "Fixture Commander", { pairing }));
      return source;
    }

    const families: Array<{
      name: string;
      pairing: CommanderPairingMarker[];
      expected: CommanderPartnerHint;
    }> = [
      { name: "Partner", pairing: [{ kind: "partner" }], expected: { kind: "partner" } },
      {
        name: "Partner with",
        pairing: [{ kind: "partner-with", targetEnglishName: "Krav, the Unredeemed" }],
        expected: { kind: "partner-with", partnerName: "Krav, the Unredeemed" },
      },
      { name: "Friends forever", pairing: [{ kind: "friends-forever" }], expected: { kind: "friends-forever" } },
      {
        name: "Choose a Background",
        pairing: [{ kind: "choose-a-background" }],
        expected: { kind: "choose-a-background" },
      },
      {
        name: "Doctor's companion",
        pairing: [{ kind: "doctors-companion" }],
        expected: { kind: "doctors-companion" },
      },
      {
        name: "keyed Partner",
        pairing: [{ kind: "partner-keyed", key: "survivors", label: "Survivors" }],
        expected: { kind: "partner-keyed", key: "survivors", label: "Survivors" },
      },
      {
        name: "generic Partner beside a named partner",
        pairing: [{ kind: "partner" }, { kind: "partner-with", targetEnglishName: "Other" }],
        expected: { kind: "partner" },
      },
    ];
    for (const family of families) {
      it(`derives ${family.name} from sourced facts`, () => {
        const commanders = [entry(1, "commander", ids.commander, "Fixture Commander")];
        expect(commanderPartnerHint(version(commanders), hintFacts(known(family.pairing)))).toEqual(family.expected);
      });
    }

    it("keeps a label-less keyed marker's lowercase key for display fallback", () => {
      const commanders = [entry(1, "commander", ids.commander, "Fixture Commander")];
      expect(
        commanderPartnerHint(version(commanders), hintFacts(known([{ kind: "partner-keyed", key: "survivors" }]))),
      ).toEqual({ kind: "partner-keyed", key: "survivors" });
    });

    it("stays hidden with zero or two commanders", () => {
      const partnerFacts = hintFacts(known([{ kind: "partner" }]));
      expect(commanderPartnerHint(version([]), partnerFacts)).toBeUndefined();
      const two = new Map(partnerFacts);
      two.set(ids.partnerA, facts(ids.partnerA, "Partner A", { pairing: known([{ kind: "partner" }]) }));
      two.set(ids.partnerB, facts(ids.partnerB, "Partner B", { pairing: known([{ kind: "partner" }]) }));
      expect(
        commanderPartnerHint(
          version([entry(1, "commander", ids.partnerA, "Partner A"), entry(2, "commander", ids.partnerB, "Partner B")]),
          two,
        ),
      ).toBeUndefined();
    });

    it("stays hidden without sourced pairing facts or a permitting marker", () => {
      const commanders = [entry(1, "commander", ids.commander, "Fixture Commander")];
      expect(commanderPartnerHint(version(commanders), new Map(baseFacts))).toBeUndefined();
      expect(
        commanderPartnerHint(version(commanders), hintFacts({ state: "unknown", reason: "not-in-source" })),
      ).toBeUndefined();
      expect(commanderPartnerHint(version(commanders), hintFacts(known([])))).toBeUndefined();
      expect(commanderPartnerHint(version(commanders), hintFacts(known([{ kind: "background" }])))).toBeUndefined();
      expect(commanderPartnerHint(version(commanders), hintFacts(known([{ kind: "doctor" }])))).toBeUndefined();
      expect(
        commanderPartnerHint(
          version([entry(1, "commander", ids.commander, "Fixture Commander", 2)]),
          hintFacts(known([{ kind: "partner" }])),
        ),
      ).toBeUndefined();
    });

    it("never changes the passive validity result", () => {
      const commanders = [entry(1, "commander", ids.commander, "Fixture Commander")];
      const result = evaluate(commanders, hintFacts(known([{ kind: "partner" }])));
      expect(result).toMatchObject({ state: "in-progress", issues: ["count-under"] });
      expect(commanderPartnerHint(version(commanders), hintFacts(known([{ kind: "partner" }])))).toEqual({
        kind: "partner",
      });
    });
  });
});

describe("No format validation", () => {
  it("reports unresolved identities without applying Commander rules", () => {
    const original = version([
      entry(1, "mainboard", ids.offColor, "Spell", 150),
      entry(2, "sideboard", ids.spell, "Unresolved"),
    ]);
    const input = deckVersionSchema.parse({
      ...original,
      format: "no-format",
      entries: [
        original.entries[0],
        { ...original.entries[1], identity: { state: "unknown", unresolvedId: ids.spell, reason: "not-provided" } },
      ],
    });
    const result = evaluateCommanderDeckValidation(input, baseFacts);
    expect(result.issues).toEqual(["identity-unknown"]);
    expect(result).not.toHaveProperty("requiredPlayableQuantity");
    expect(result.state).not.toBe("valid");
    const empty = evaluateCommanderDeckValidation({ ...version([]), format: "no-format" }, baseFacts);
    expect(empty.issues).toEqual([]);
    expect(commanderDeckValidationResultSchema.safeParse({ ...empty, requiredPlayableQuantity: 100 }).success).toBe(
      false,
    );
    expect(evaluateCommanderDeckValidation({ ...input, format: "modern-paper" }, baseFacts)).toEqual({
      ...result,
      format: "modern-paper",
    });
  });
});
