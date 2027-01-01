import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { normalizeScryfallCommanderCatalogFacts } from "./commander-catalog-normalize.js";

const source = {
  schemaVersion: 1 as const,
  snapshotId: "90000000-0000-4000-8000-000000000001",
  provider: "scryfall",
  feed: "oracle_cards",
  providerUpdatedAt: { state: "known" as const, value: "2026-09-25T00:00:00.000Z" },
  retrievedAt: "2026-09-25T01:00:00.000Z",
  contentSha256: "a".repeat(64),
  sourceSchema: "scryfall-card-object-v7",
};

interface Fixture {
  case: string;
  card: unknown;
}

const fixtures = JSON.parse(
  readFileSync(new URL("../../../data/fixtures/commander-legality/catalog-projection.json", import.meta.url), "utf8"),
) as Fixture[];

function fixture(name: string) {
  const input = fixtures.find((item) => item.case === name)?.card;
  if (!input) throw new Error(`Missing Commander catalog fixture: ${name}`);
  const result = normalizeScryfallCommanderCatalogFacts(input, source);
  if (!result) throw new Error(`Fixture ${name} did not produce a projection`);
  return result;
}

describe("Scryfall Commander catalog fact normalization", () => {
  it("projects ordinary single-face facts without inventing rule permissions", () => {
    const result = fixture("ordinary-single-face");

    expect(result.characteristics).toHaveLength(1);
    expect(result.characteristics[0]?.role).toBe("single");
    expect(result.colorIdentity).toEqual({ state: "known", value: ["W", "U"] });
    expect(result.commanderPermissions).toEqual({ state: "known", value: [] });
    expect(result.interchangeableNames).toMatchObject({ state: "unknown", reason: "not-in-source" });
  });

  it("keeps exact permission, pairing target, and copy-count inputs", () => {
    const result = fixture("permission-pair-and-copy");

    expect(result.commanderPermissions).toEqual({ state: "known", value: ["can-be-one-of-commanders"] });
    expect(result.pairing).toEqual({
      state: "known",
      value: [{ kind: "partner-with", targetEnglishName: "Exact Counterpart" }],
    });
    expect(result.copyPermission).toEqual({
      state: "known",
      value: { kind: "up-to", maximum: 4, targetEnglishName: "Archive Twin" },
    });
  });

  it("models keyed Partner variants and Friends forever as distinct pairing markers", () => {
    expect(fixture("partner-survivors-rick").pairing).toEqual({
      state: "known",
      value: [{ kind: "partner-keyed", key: "survivors", label: "Survivors" }],
    });
    expect(fixture("partner-survivors-daryl").pairing).toEqual({
      state: "known",
      value: [{ kind: "partner-keyed", key: "survivors", label: "Survivors" }],
    });
    expect(fixture("friends-forever").pairing).toEqual({ state: "known", value: [{ kind: "friends-forever" }] });
  });

  it("keeps Partner-shaped flavour text out of pairing facts, so it never produces a hint", () => {
    expect(fixture("partner-flavour-text").pairing).toEqual({ state: "known", value: [] });
  });

  it("reports an unrecognized Partner-style ability as unsupported, never as a pairing", () => {
    expect(fixture("partner-unmodeled").pairing).toMatchObject({ state: "unsupported", reason: "unmodeled-rule" });
  });

  it("retains all modal, split, adventure, and meld characteristics", () => {
    const modal = fixture("modal-double-face");
    const split = fixture("split-card");
    const adventure = fixture("adventure-card");
    const meld = fixture("meld-part");
    const meldResult = fixture("meld-result");

    expect(modal.characteristics.map((face) => face.role)).toEqual(["front", "back"]);
    expect(modal.characteristics[1]?.colorIndicator).toEqual({ state: "known", value: ["B"] });
    expect(split.characteristics.map((face) => face.role)).toEqual(["split-part", "split-part"]);
    expect(adventure.characteristics.map((face) => face.role)).toEqual(["single", "adventure"]);
    expect(
      modal.companionPredicateInputs.typeLines.state === "known" ? modal.companionPredicateInputs.typeLines.value : [],
    ).toHaveLength(1);
    expect(
      split.companionPredicateInputs.typeLines.state === "known" ? split.companionPredicateInputs.typeLines.value : [],
    ).toHaveLength(2);
    expect(
      adventure.companionPredicateInputs.typeLines.state === "known"
        ? adventure.companionPredicateInputs.typeLines.value
        : [],
    ).toHaveLength(1);
    expect(meld.characteristics[0]?.role).toBe("meld-part");
    expect(meldResult.characteristics[0]?.role).toBe("meld-result");
    expect(meld.alternativeLinks).toMatchObject({
      state: "known",
      value: [
        { kind: "meld-part", englishName: "Archive Half" },
        { kind: "meld-part", englishName: "Other Half" },
        { kind: "meld-result", englishName: "Whole Archive" },
      ],
    });
  });

  it("projects pre-game and Companion predicate inputs independently", () => {
    const result = fixture("pregame-and-companion");

    expect(result.preGameChoice).toEqual({
      state: "known",
      value: { kind: "choose-color", minimum: 1, maximum: 1 },
    });
    expect(result.companionPredicateInputs.companionCondition).toEqual({
      state: "known",
      value: "Each nonland card in your starting deck has mana value 3 or less.",
    });
  });

  it("keeps basic-land type and produced-mana inputs distinct", () => {
    const result = fixture("basic-land");

    expect(result.basicLandTypes).toEqual({ state: "known", value: ["Plains"] });
    expect(result.producedMana).toEqual({ state: "known", value: ["W"] });
  });

  it("keeps a provider-produced symbol outside the modeled mana vocabulary explicit", () => {
    const result = normalizeScryfallCommanderCatalogFacts(
      {
        object: "card",
        id: "90000000-0000-4000-8000-000000000010",
        oracle_id: "90000000-0000-4000-8000-000000000011",
        name: "Tap Output Fixture",
        layout: "normal",
        color_identity: [],
        produced_mana: ["T"],
        mana_cost: "{2}",
        cmc: 2,
        type_line: "Artifact",
        oracle_text: "{T}: Add {T}.",
        colors: [],
        set: "tst",
        set_name: "Test Set",
        collector_number: "10",
        lang: "en",
        finishes: ["nonfoil"],
        games: ["paper"],
      },
      source,
    );

    expect(result?.producedMana).toEqual({
      state: "unsupported",
      reason: "unmodeled-rule",
      detail: "Scryfall produced_mana contains unmodeled value(s): T.",
    });
  });

  it("keeps oversized provider relation lists explicit instead of rejecting the catalog", () => {
    const result = normalizeScryfallCommanderCatalogFacts(
      {
        object: "card",
        id: "90000000-0000-4000-8000-000000000020",
        oracle_id: "90000000-0000-4000-8000-000000000021",
        name: "Relation List Fixture",
        layout: "normal",
        color_identity: [],
        mana_cost: "{2}",
        cmc: 2,
        type_line: "Artifact",
        oracle_text: "",
        colors: [],
        set: "tst",
        set_name: "Test Set",
        collector_number: "11",
        lang: "en",
        finishes: ["nonfoil"],
        games: ["paper"],
        all_parts: Array.from({ length: 101 }, (_, index) => ({
          object: "related_card",
          id: `90000000-0000-4000-8000-${String(index + 100).padStart(12, "0")}`,
          component: "combo_piece",
          name: `Related Piece ${index}`,
          type_line: "Artifact",
          uri: "https://api.scryfall.com/cards/90000000-0000-4000-8000-000000000100",
        })),
      },
      source,
    );

    expect(result?.alternativeLinks).toEqual({
      state: "unsupported",
      reason: "unmodeled-rule",
      detail:
        "Scryfall all_parts contains 101 modeled alternative links; the Commander projection caps this fact at 100.",
    });
  });

  it("keeps absent catalog fields unknown and does not use a localized printed name as identity", () => {
    const result = fixture("missing-fields");

    expect(result.englishName).toBe("Incomplete Archive");
    expect(result.characteristicsComplete).toEqual({ state: "known", value: false });
    expect(result.characteristics[0]?.manaCost).toMatchObject({ state: "unknown", reason: "not-in-source" });
    expect(result.commanderPermissions).toMatchObject({ state: "unknown", reason: "not-in-source" });
    expect(result.companionPredicateInputs.manaValue).toMatchObject({ state: "unknown", reason: "not-in-source" });
  });

  it("treats prepare and card-level colors as complete without inventing face colors", () => {
    const prepare = fixture("prepare-card");

    expect(prepare.characteristicsComplete).toEqual({ state: "known", value: true });
    expect(prepare.characteristics.map((face) => face.role)).toEqual(["single", "alternative"]);
    expect(prepare.characteristics.map((face) => face.colors)).toEqual([
      { state: "unknown", reason: "not-in-source" },
      { state: "unknown", reason: "not-in-source" },
    ]);
    expect(fixture("adventure-card-root-colors").characteristicsComplete).toEqual({ state: "known", value: true });
    expect(fixture("adventure-card-no-colors").characteristicsComplete).toEqual({ state: "known", value: false });
  });

  it("projects a reversible card from the Oracle identity its faces agree on", () => {
    const result = normalizeScryfallCommanderCatalogFacts(
      {
        object: "card",
        id: "90000000-0000-4000-8000-000000000012",
        name: "Fixture Front // Fixture Front",
        layout: "reversible_card",
        color_identity: ["W"],
        set: "tst",
        set_name: "Test Set",
        collector_number: "12",
        lang: "en",
        finishes: ["nonfoil"],
        games: ["paper"],
        card_faces: [
          {
            oracle_id: "90000000-0000-4000-8000-000000000010",
            name: "Fixture Front",
            mana_cost: "{W}",
            type_line: "Legendary Creature — Fixture",
            oracle_text: "Front oracle",
            colors: ["W"],
            power: "1",
            toughness: "1",
          },
          {
            oracle_id: "90000000-0000-4000-8000-000000000010",
            name: "Fixture Front",
            mana_cost: "{W}",
            type_line: "Legendary Creature — Fixture",
            oracle_text: "Front oracle",
            colors: ["W"],
            power: "1",
            toughness: "1",
          },
        ],
      },
      source,
    );

    expect(result?.oracleId).toBe("90000000-0000-4000-8000-000000000010");
    expect(result?.characteristics.map((face) => face.role)).toEqual(["front", "back"]);
  });
});
