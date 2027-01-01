import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  deckIdSchema,
  deckVersionIdSchema,
  snapshotIdSchema,
  type CommanderDeckLegalityResponse,
  type CommanderLegalityFinding,
} from "@mtg-tool/shared";
import {
  assertLegalityResponseTarget,
  DeckLegalityPanel,
  UnavailableLegalityMessage,
  deckLegalityUrl,
  deckSizeLabel,
  findingCards,
  groupFindingsByReason,
  legalityFindingLabel,
} from "./legality.js";

const deckId = deckIdSchema.parse("10000000-0000-4000-8000-000000000001");
const versionId = deckVersionIdSchema.parse("10000000-0000-4000-8000-000000000002");
const profileId = "commander-fixture-v1";
const catalogSnapshotId = snapshotIdSchema.parse("10000000-0000-4000-8000-000000000003");

function finding(
  state: CommanderLegalityFinding["state"],
  reason: CommanderLegalityFinding["reason"],
): CommanderLegalityFinding {
  return { state, reason, profileId, scope: "deck" };
}

function evaluated(): Extract<CommanderDeckLegalityResponse, { state: "evaluated" }> {
  return {
    state: "evaluated",
    deckId,
    deckVersionId: versionId,
    deckRevision: 4,
    profileId,
    effectiveDate: "2026-09-25",
    catalogSnapshotId,
    result: {
      schemaVersion: 1,
      state: "illegal",
      profileId,
      effectiveDate: "2026-09-25",
      catalogSnapshotId,
      findings: [
        finding("legal", "deck-size"),
        finding("unknown", "banned-list-unknown"),
        finding("illegal", "commander-count"),
        finding("unsupported", "pre-game-choice-unsupported"),
      ],
    },
  };
}

describe("legality finding cards", () => {
  const oracleId = "50000000-0000-4000-8000-000000000001";
  const entry = (entryId: string, name: string, id: string | null, board = "mainboard") =>
    ({
      entryId,
      name,
      board,
      quantity: 1,
      identity: id ? { state: "known", oracleId: id } : { state: "unknown", reason: "unresolved" },
      printing: { state: "unlocked" },
    }) as never;

  it("names each matching deck card once, in deck order", () => {
    const entries = [
      entry("e1", "Sol Ring", oracleId),
      entry("e2", "Sol Ring", oracleId, "maybeboard"),
      entry("e3", "Island", "50000000-0000-4000-8000-000000000002"),
      entry("e4", "Mystery", null),
    ];
    expect(
      findingCards({ ...finding("illegal", "commander-eligibility"), oracleId: oracleId as never }, entries),
    ).toEqual([{ entryId: "e1", name: "Sol Ring" }]);
  });

  it("returns no cards (so no empty list renders) when the finding names no card or none match", () => {
    expect(findingCards(finding("illegal", "commander-eligibility"), [entry("e1", "Sol Ring", oracleId)])).toEqual([]);
    expect(findingCards({ ...finding("illegal", "commander-eligibility"), oracleId: oracleId as never }, [])).toEqual(
      [],
    );
  });
});

describe("Decks Commander legality presentation", () => {
  it("exposes the separate profile-pinned legality report on demand", () => {
    expect(typeof DeckLegalityPanel).toBe("function");
  });

  const unavailableReasons = {
    "deck-not-found": true,
    "version-not-found": true,
    "no-active-profile": true,
    "profile-catalog-unavailable": true,
    "catalog-snapshot-mismatch": true,
    "missing-card-facts": true,
  } satisfies Record<Extract<CommanderDeckLegalityResponse, { state: "unavailable" }>["reason"], true>;

  it.each(Object.keys(unavailableReasons) as Array<keyof typeof unavailableReasons>)(
    "renders plain unavailable copy for %s",
    (reason) => {
      const html = renderToStaticMarkup(createElement(UnavailableLegalityMessage, { reason }));
      expect(html).toContain("Legality check unavailable right now.");
      expect(html).not.toMatch(/rules list|profile|facts snapshot|Maintenance|Settings/i);
    },
  );

  it("requests the exact immutable version instead of an unpinned active head", () => {
    expect(deckLegalityUrl("deck id/one", "version id/two")).toBe(
      "/api/decks/deck%20id%2Fone/legality?versionId=version%20id%2Ftwo",
    );
  });

  it("counts the deck against the profile's size and says when that size is unknown", () => {
    expect(deckSizeLabel(98, { state: "known", value: { exact: 100 } })).toEqual({ text: "98/100 cards", short: true });
    expect(deckSizeLabel(60, { state: "known", value: { exact: 60 } })).toEqual({ text: "60/60 cards", short: false });
    expect(deckSizeLabel(58, { state: "known", value: { min: 60, max: null } })).toEqual({
      text: "58 cards · at least 60 needed",
      short: true,
    });
    expect(deckSizeLabel(98, { state: "unknown", reason: "not-in-source" })).toEqual({
      text: "98 cards · deck size unknown",
      short: false,
    });
    // A result stored before profiles carried a size is a Commander result.
    expect(deckSizeLabel(98, undefined).text).toBe("98/100 cards");
  });

  it("groups findings by one plain reason label, so a check and its unknown form share a line", () => {
    expect(
      groupFindingsByReason([
        finding("illegal", "banned-card"),
        finding("illegal", "commander-count"),
        finding("illegal", "banned-card"),
      ]).map((group) => [group.label, group.findings.length]),
    ).toEqual([
      ["Banned card", 2],
      ["Commander count", 1],
    ]);
  });

  it("uses the same human label for a check while its state remains separately visible", () => {
    expect(legalityFindingLabel("companion-condition")).toBe("Companion condition");
    expect(legalityFindingLabel("companion-condition-unknown")).toBe("Companion condition");
    expect(legalityFindingLabel("companion-condition-unsupported")).toBe("Companion condition");
  });

  it("rejects an unsupported result for another saved version", () => {
    const unsupported = {
      state: "unsupported-format" as const,
      format: "no-format" as const,
      deckId,
      deckVersionId: versionId,
      deckRevision: 4,
    };
    expect(assertLegalityResponseTarget(unsupported, deckId, versionId)).toEqual(unsupported);
    expect(() =>
      assertLegalityResponseTarget(
        unsupported,
        deckId,
        deckVersionIdSchema.parse("20000000-0000-4000-8000-000000000002"),
      ),
    ).toThrow("another saved version");
  });

  it("rejects cross-deck and stale-version responses", () => {
    expect(assertLegalityResponseTarget(evaluated(), deckId, versionId)).toEqual(evaluated());
    expect(() =>
      assertLegalityResponseTarget(
        { ...evaluated(), deckId: deckIdSchema.parse("20000000-0000-4000-8000-000000000001") },
        deckId,
        versionId,
      ),
    ).toThrow("another deck");
    expect(() =>
      assertLegalityResponseTarget(
        { ...evaluated(), deckVersionId: deckVersionIdSchema.parse("20000000-0000-4000-8000-000000000002") },
        deckId,
        versionId,
      ),
    ).toThrow("another saved version");
  });

  it("accepts a typed missing-version result only for the requested version", () => {
    const unavailable: CommanderDeckLegalityResponse = {
      state: "unavailable",
      reason: "version-not-found",
      deckId,
      requestedVersionId: versionId,
    };
    expect(assertLegalityResponseTarget(unavailable, deckId, versionId)).toEqual(unavailable);
    expect(() =>
      assertLegalityResponseTarget(
        { ...unavailable, requestedVersionId: deckVersionIdSchema.parse("20000000-0000-4000-8000-000000000002") },
        deckId,
        versionId,
      ),
    ).toThrow("another saved version");
  });
});
