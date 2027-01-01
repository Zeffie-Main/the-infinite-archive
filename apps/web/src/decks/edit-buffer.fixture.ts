import { deckDocumentSchema, neutralSocialPolicy } from "@mtg-tool/shared";

const unknown = { state: "unknown", reason: "not-provided" };
export const document = deckDocumentSchema.parse({
  schemaVersion: 1,
  deckId: "10000000-0000-4000-8000-000000000001",
  createdAt: "2026-10-08T00:00:00Z",
  version: {
    versionId: "20000000-0000-4000-8000-000000000001",
    revision: 1,
    previousVersionId: null,
    createdAt: "2026-10-08T00:00:00Z",
    title: "Buffered lands",
    format: "commander-paper-multiplayer",
    notes: "",
    entries: [
      {
        entryId: "30000000-0000-4000-8000-000000000001",
        name: "Fixture land",
        board: "mainboard",
        quantity: 1,
        identity: { state: "known", oracleId: "40000000-0000-4000-8000-000000000001" },
        printing: { state: "unlocked" },
      },
    ],
    preferences: {
      schemaVersion: 1,
      budget: unknown,
      collectionMode: unknown,
      availability: unknown,
      strategy: unknown,
      normalizedStrategyTags: unknown,
      powerIntent: unknown,
      complexity: unknown,
      proxies: unknown,
      infiniteCombos: unknown,
      tutors: unknown,
      reservedList: unknown,
      protectedCards: [],
      dislikedCards: [],
      printingChoices: {
        gameMedium: "paper",
        preferredLanguages: unknown,
        allowedFinishes: unknown,
        conditions: unknown,
      },
      socialPolicy: neutralSocialPolicy(),
    },
  },
});
