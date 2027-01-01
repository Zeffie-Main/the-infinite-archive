import { describe, expect, it } from "vitest";
import {
  deckTextExportFilename,
  deckTextExportPreviewSchema,
  deckTextExportQuerySchema,
  renderDeckNamesText,
} from "./deck-text-export.js";
import {
  compareDeckVersions,
  DECK_TITLE_MAX_LENGTH,
  type DeckDocument,
  type DeckPreferenceSnapshot,
  deckDocumentSchema,
  deckEntrySchema,
  deckTokenSchema,
  parseDeckDocument,
  serializeDeckDocument,
} from "./decks.js";
import { neutralSocialPolicy } from "./social-policy.js";

const ids = {
  deck: "10000000-0000-4000-8000-000000000001",
  version1: "20000000-0000-4000-8000-000000000001",
  version2: "20000000-0000-4000-8000-000000000002",
  entry1: "30000000-0000-4000-8000-000000000001",
  entry2: "30000000-0000-4000-8000-000000000002",
  entry3: "30000000-0000-4000-8000-000000000003",
  oracle1: "40000000-0000-4000-8000-000000000001",
  oracle2: "40000000-0000-4000-8000-000000000002",
  printing1: "50000000-0000-4000-8000-000000000001",
  token1: "50000000-0000-4000-8000-000000000002",
  token2: "50000000-0000-4000-8000-000000000003",
  unresolved1: "60000000-0000-4000-8000-000000000001",
  unresolved2: "60000000-0000-4000-8000-000000000002",
} as const;

const unknown = { state: "unknown", reason: "not-provided" } as const;

const preferences: DeckPreferenceSnapshot = {
  schemaVersion: 1,
  budget: unknown,
  collectionMode: { state: "known", value: "owned-only" },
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

function document(overrides: Partial<DeckDocument["version"]> = {}): DeckDocument {
  return deckDocumentSchema.parse({
    schemaVersion: 1,
    deckId: ids.deck,
    createdAt: "2026-09-15T12:00:00.000Z",
    version: {
      versionId: ids.version1,
      revision: 1,
      previousVersionId: null,
      createdAt: "2026-09-15T12:00:00.000Z",
      title: "Offline Commander deck",
      format: "commander-paper-multiplayer",
      notes: "",
      preferences,
      entries: [
        {
          entryId: ids.entry2,
          board: "considering",
          quantity: 1,
          name: "Unresolved source line",
          identity: {
            state: "unknown",
            unresolvedId: ids.unresolved1,
            reason: "unresolved",
          },
          printing: { state: "unlocked" },
        },
        {
          entryId: ids.entry1,
          board: "commander",
          quantity: 1,
          name: "Fixture Commander",
          identity: { state: "known", oracleId: ids.oracle1 },
          printing: {
            state: "printing",
            printingId: ids.printing1,
            finish: { state: "exact", value: "foil" },
          },
        },
      ],
      ...overrides,
    },
  });
}

describe("deck title limit", () => {
  it("accepts a 500-character document title and refuses 501", () => {
    expect(DECK_TITLE_MAX_LENGTH).toBe(500);
    expect(document({ title: "x".repeat(DECK_TITLE_MAX_LENGTH) }).version.title).toBe("x".repeat(500));
    expect(() => document({ title: "x".repeat(DECK_TITLE_MAX_LENGTH + 1) })).toThrow();
  });
});

describe("destination deck text exports", () => {
  const knownDeck = () => {
    const source = document();
    const commander = source.version.entries.find((entry) => entry.identity.state === "known")!;
    return document({ entries: [commander, { ...commander, entryId: ids.entry3, board: "mainboard", quantity: 2 }] });
  };
  it.each(["arena", "moxfield", "mtgo"] as const)(
    "exports %s playable quantities with explicit board and printing losses",
    (destination) => {
      const source = knownDeck();
      source.version.entries.push({
        ...source.version.entries[1]!,
        entryId: ids.entry2,
        board: "sideboard",
        quantity: 5,
      });
      const before = structuredClone(source);
      const preview = renderDeckNamesText(source, destination);
      expect(preview.content).toBe("1 Fixture Commander\n2 Fixture Commander\n");
      expect(preview.exportedQuantity).toBe(3);
      expect(preview.losses.map((loss) => loss.code)).toEqual([
        "printing-choices",
        "commander-placement",
        "omitted-board",
      ]);
      expect(preview.losses[2]?.detail).toContain("5 copies in 1 row");
      expect(source).toEqual(before);
    },
  );
  it("plain text retains every board and its quantity without implying preservation of IDs or printing locks", () => {
    const source = knownDeck();
    source.version.entries[1]!.board = "companion";
    expect(renderDeckNamesText(source, "plain-text")).toMatchObject({
      content: "// COMMANDER\n1 Fixture Commander\n\n// COMPANION\n2 Fixture Commander\n",
      exportedQuantity: 3,
      losses: [{ code: "printing-choices" }],
    });
  });
  it("refuses exported unresolved identities and row injection; omitted unknown ideas remain omitted", () => {
    const source = document();
    expect(() => renderDeckNamesText(source, "plain-text")).toThrow("identity");
    expect(renderDeckNamesText(source, "arena").losses).toContainEqual(
      expect.objectContaining({ code: "omitted-board" }),
    );
    for (const name of ["Bad\nName", "Bad\rName", "Bad\tName", "Bad\u2028Name", "Bad\u0000Name"]) {
      const unsafe = knownDeck();
      unsafe.version.entries[0]!.name = name;
      expect(() => renderDeckNamesText(unsafe, "arena")).toThrow("one text row");
    }
  });
  it("makes empty playable lists unavailable and empty readable documents explicit", () => {
    const source = document({ entries: [] });
    expect(() => renderDeckNamesText(source, "mtgo")).toThrow("no playable cards");
    expect(renderDeckNamesText(source, "plain-text")).toMatchObject({ exportedQuantity: 0, content: "\n", losses: [] });
  });
  it("requires an exact version and refuses extra query authority and malformed previews", () => {
    const query = { destination: "arena", expectedActiveVersionId: ids.version1, includePrintings: "false" };
    expect(deckTextExportQuerySchema.parse(query).includePrintings).toBe(false);
    for (const value of [
      { ...query, destination: "unknown" },
      { ...query, includePrintings: "yes" },
      { ...query, expectedActiveVersionId: "bad" },
      { ...query, rawProposal: {} },
    ])
      expect(deckTextExportQuerySchema.safeParse(value).success).toBe(false);
    expect(deckTextExportPreviewSchema.safeParse({ state: "available", content: "unbound output" }).success).toBe(
      false,
    );
  });
  it("accepts the builder's spaced names in the preview schema and rejects unsafe ones", () => {
    const available = (filename: string) =>
      deckTextExportPreviewSchema.safeParse({
        deckId: "e5cdb887-6764-4595-88f8-95e47fe101f7",
        state: "available",
        destination: "manabox",
        includePrintings: false,
        versionId: "e5cdb887-6764-4595-88f8-95e47fe101f6",
        content: "1 Sol Ring",
        filename,
        exportedQuantity: 1,
        losses: [],
        evidence: "local-manabox-codec",
      }).success;
    // 49 chars then a space: the 50-character cut must not leave a trailing space.
    for (const title of ["My Deck", "Élan 侍", "Mother-of-Runes", "CON", "a".repeat(49) + " tail", "word ".repeat(40)])
      expect(available(deckTextExportFilename(title))).toBe(true);
    for (const bad of ["../x.txt", "a/b.txt", " lead.txt", "trail .txt", "two  spaces.txt", ".txt"])
      expect(available(bad)).toBe(false);
  });
  it("keeps Unicode filenames safe and bounded", () => {
    expect(deckTextExportFilename(" ../ Élan / 侍 ")).toBe("Élan 侍.txt");
    expect(deckTextExportFilename("!!!")).toBe("deck.txt");
    expect(deckTextExportFilename("Atraxa")).toBe("Atraxa.txt");
    expect(deckTextExportFilename("CON")).toBe("CON file.txt");
    expect(deckTextExportFilename("Élan")).toBe("Élan.txt");
  });
});

describe("deck document contracts", () => {
  it("accepts no category field on an entry (#1105)", () => {
    const [entry] = document().version.entries;
    expect(deckEntrySchema.safeParse({ ...entry, category: "Ramp" }).success).toBe(false);
    expect(deckEntrySchema.parse(entry)).not.toHaveProperty("category");
  });

  it("accepts no bracket field: a stored target or free-text bracket is not part of the contract (#1098)", () => {
    for (const extra of [{ bracketTarget: { state: "set", value: 3 } }, { bracketNote: "casual" }, { bracket: "3" }])
      expect(
        deckDocumentSchema.safeParse({
          ...document(),
          version: { ...document().version, preferences: { ...preferences, ...extra } },
        }).success,
        JSON.stringify(extra),
      ).toBe(false);
    expect(deckDocumentSchema.safeParse(document()).success).toBe(true);
  });

  it("accepts sideboard as a distinct non-playable board", () => {
    const parsed = deckDocumentSchema.parse(
      document({
        entries: [
          {
            entryId: ids.entry3,
            board: "sideboard",
            quantity: 1,
            name: "Fixture Spell",
            identity: { state: "known", oracleId: ids.oracle2 },
            printing: { state: "unlocked" },
          },
        ],
      }),
    );
    expect(parsed.version.entries[0]?.board).toBe("sideboard");
  });

  it("round trips a canonical document while preserving boards, locks, and explicit unknowns", () => {
    const serialized = serializeDeckDocument(document());
    const parsed = parseDeckDocument(serialized);
    expect(parsed.version.entries.map((entry) => entry.board)).toEqual(["commander", "considering"]);
    expect(parsed.version.entries[0]?.printing).toEqual({
      state: "printing",
      printingId: ids.printing1,
      finish: { state: "exact", value: "foil" },
    });
    expect(parsed.version.entries[1]?.identity).toMatchObject({
      state: "unknown",
      unresolvedId: ids.unresolved1,
      reason: "unresolved",
    });
    expect(parsed.version.tokens).toEqual([]);
    expect(serializeDeckDocument(parsed)).toBe(serialized);
  });

  it("parses a legacy document without tokens and canonically sorts stored tokens", () => {
    const legacy = JSON.parse(serializeDeckDocument(document())) as { version: { tokens?: unknown } };
    delete legacy.version.tokens;
    expect(parseDeckDocument(JSON.stringify(legacy)).version.tokens).toEqual([]);

    const tokens = [
      deckTokenSchema.parse({
        relatedScryfallId: ids.token2,
        name: "Zombie",
        typeLine: "Token Creature — Zombie",
        image: { printingId: ids.token2, faceIndex: -1 },
      }),
      deckTokenSchema.parse({ relatedScryfallId: ids.token1, name: "Angel", typeLine: "Token Creature — Angel" }),
    ];
    const parsed = parseDeckDocument(serializeDeckDocument(document({ tokens })));
    expect(parsed.version.tokens.map((token) => token.name)).toEqual(["Angel", "Zombie"]);
    expect(parsed.version.tokens[1]?.image).toEqual({ printingId: ids.token2, faceIndex: -1 });
  });

  it("reports a token change by stored printing, ignoring list order", () => {
    const before = document({
      tokens: [
        deckTokenSchema.parse({ relatedScryfallId: ids.token1, name: "Angel" }),
        deckTokenSchema.parse({ relatedScryfallId: ids.token2, name: "Zombie" }),
      ],
    });
    const reordered = document({
      tokens: [
        deckTokenSchema.parse({ relatedScryfallId: ids.token2, name: "Zombie" }),
        deckTokenSchema.parse({ relatedScryfallId: ids.token1, name: "Angel" }),
      ],
    });
    expect(compareDeckVersions(before, reordered).tokensChanged).toBe(false);
    const changed = document({
      tokens: [deckTokenSchema.parse({ relatedScryfallId: ids.token2, name: "Zombie" })],
    });
    expect(compareDeckVersions(before, changed).tokensChanged).toBe(true);
  });

  it("accepts Commander and no-format versions and refuses an unknown format", () => {
    expect(document().version.format).toBe("commander-paper-multiplayer");
    expect(parseDeckDocument(serializeDeckDocument(document({ format: "no-format" }))).version.format).toBe(
      "no-format",
    );
    const base = document();
    expect(deckDocumentSchema.safeParse({ ...base, version: { ...base.version, format: "modern" } }).success).toBe(
      false,
    );
  });

  it("rejects malformed versions, duplicate entry IDs, extra fields, and unknown printing locks", () => {
    const base = document();
    expect(deckDocumentSchema.safeParse({ ...base, unsupported: true }).success).toBe(false);
    expect(deckDocumentSchema.safeParse({ ...base, schemaVersion: 2 }).success).toBe(false);
    expect(
      deckDocumentSchema.safeParse({
        ...base,
        version: { ...base.version, revision: 2, previousVersionId: null },
      }).success,
    ).toBe(false);
    expect(
      deckDocumentSchema.safeParse({
        ...base,
        version: {
          ...base.version,
          entries: [base.version.entries[0], base.version.entries[0]],
        },
      }).success,
    ).toBe(false);
    expect(
      deckDocumentSchema.safeParse({
        ...base,
        version: {
          ...base.version,
          entries: [
            {
              ...base.version.entries[0],
              printing: {
                state: "printing",
                printingId: ids.printing1,
                finish: { state: "any" },
              },
            },
          ],
        },
      }).success,
    ).toBe(false);
    expect(() => parseDeckDocument("not json")).toThrow("not valid JSON");
  });

  it("compares by Oracle, board, and printing constraints rather than display name or row identity", () => {
    const before = document({
      entries: [
        {
          entryId: ids.entry1,
          board: "mainboard",
          quantity: 1,
          name: "Old display name",
          identity: { state: "known", oracleId: ids.oracle1 },
          printing: { state: "unlocked" },
        },
      ],
    });
    const after = document({
      versionId: ids.version2,
      revision: 2,
      previousVersionId: ids.version1,
      entries: [
        {
          entryId: ids.entry2,
          board: "mainboard",
          quantity: 2,
          name: "New display name",
          identity: { state: "known", oracleId: ids.oracle1 },
          printing: { state: "unlocked" },
        },
        {
          entryId: ids.entry3,
          board: "maybeboard",
          quantity: 1,
          name: "Another fixture",
          identity: { state: "known", oracleId: ids.oracle2 },
          printing: { state: "unlocked" },
        },
      ],
    });
    const comparison = compareDeckVersions(before, after);
    expect(
      comparison.entryChanges.map((change) => ({
        board: change.board,
        before: change.beforeQuantity,
        after: change.afterQuantity,
      })),
    ).toEqual([
      { board: "mainboard", before: 1, after: 2 },
      { board: "maybeboard", before: 0, after: 1 },
    ]);
  });

  it("keeps printing-lock and board changes separate and refuses cross-deck comparisons", () => {
    const before = document({
      entries: [
        {
          entryId: ids.entry1,
          board: "mainboard",
          quantity: 1,
          name: "Fixture",
          identity: { state: "known", oracleId: ids.oracle1 },
          printing: { state: "unlocked" },
        },
      ],
    });
    const after = document({
      versionId: ids.version2,
      revision: 2,
      previousVersionId: ids.version1,
      entries: [
        {
          entryId: ids.entry2,
          board: "considering",
          quantity: 1,
          name: "Fixture",
          identity: { state: "known", oracleId: ids.oracle1 },
          printing: {
            state: "printing",
            printingId: ids.printing1,
            finish: { state: "any" },
          },
        },
      ],
    });
    expect(compareDeckVersions(before, after).entryChanges).toHaveLength(2);
    expect(() =>
      compareDeckVersions(before, {
        ...after,
        deckId: "10000000-0000-4000-8000-000000000002",
      }),
    ).toThrow("same stable deck identity");
  });

  it("retains saved labels and exemplar IDs while aggregating identical exact requirements without input mutation", () => {
    const entry = {
      entryId: ids.entry1,
      board: "mainboard" as const,
      quantity: 2,
      name: "First saved label",
      identity: { state: "known" as const, oracleId: ids.oracle1 },
      printing: { state: "unlocked" as const },
    };
    const before = document({
      entries: [entry, { ...entry, entryId: ids.entry2, quantity: 3, name: "Last saved label" }],
    });
    const after = document({
      versionId: ids.version2,
      revision: 2,
      previousVersionId: ids.version1,
      entries: [{ ...entry, entryId: ids.entry3, quantity: 7, name: "Current saved label" }],
    });
    const originals = structuredClone([before, after]);
    expect(compareDeckVersions(before, after).entryChanges).toEqual([
      expect.objectContaining({
        name: "Current saved label",
        beforeEntryId: ids.entry2,
        afterEntryId: ids.entry3,
        beforeQuantity: 5,
        afterQuantity: 7,
      }),
    ]);
    expect([before, after]).toEqual(originals);
  });

  it("compares unresolved lines only by their stable unresolved identity", () => {
    const before = document({
      entries: [
        {
          entryId: ids.entry1,
          board: "considering",
          quantity: 1,
          name: "Original unresolved label",
          identity: {
            state: "unknown",
            unresolvedId: ids.unresolved1,
            reason: "unresolved",
          },
          printing: { state: "unlocked" },
        },
      ],
    });
    const renamed = document({
      versionId: ids.version2,
      revision: 2,
      previousVersionId: ids.version1,
      entries: [
        {
          entryId: ids.entry2,
          board: "considering",
          quantity: 1,
          name: "Corrected unresolved label",
          identity: {
            state: "unknown",
            unresolvedId: ids.unresolved1,
            reason: "unresolved",
          },
          printing: { state: "unlocked" },
        },
      ],
    });
    expect(compareDeckVersions(before, renamed).entryChanges).toEqual([]);

    const distinct = {
      ...renamed,
      version: {
        ...renamed.version,
        entries: [
          {
            ...renamed.version.entries[0]!,
            identity: {
              state: "unknown" as const,
              unresolvedId: ids.unresolved2,
              reason: "unresolved" as const,
            },
          },
        ],
      },
    };
    expect(compareDeckVersions(before, distinct).entryChanges).toHaveLength(2);
  });
});
