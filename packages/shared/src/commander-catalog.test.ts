import { describe, expect, it } from "vitest";
import { commanderCatalogLegalityProjectionSchema } from "./commander-catalog.js";

const projection = {
  schemaVersion: 1 as const,
  oracleId: "20000000-0000-4000-8000-000000000001",
  sourceSnapshotId: "90000000-0000-4000-8000-000000000001",
  englishName: "Archive Captain",
  layout: { state: "known" as const, value: "normal" },
  characteristics: [{
    faceIndex: 0,
    role: "single" as const,
    englishName: "Archive Captain",
    manaCost: { state: "known" as const, value: "{2}{W}{U}" },
    manaValue: { state: "known" as const, value: 4 },
    typeLine: { state: "known" as const, value: "Legendary Creature — Human Advisor" },
    oracleText: { state: "known" as const, value: "Vigilance" },
    colors: { state: "known" as const, value: ["W" as const, "U" as const] },
    colorIndicator: { state: "known" as const, value: [] },
    power: { state: "known" as const, value: "3" },
    toughness: { state: "known" as const, value: "4" },
  }],
  characteristicsComplete: { state: "known" as const, value: true },
  alternativeLinks: { state: "known" as const, value: [] },
  colorIdentity: { state: "known" as const, value: ["W" as const, "U" as const] },
  producedMana: { state: "known" as const, value: ["W" as const, "U" as const] },
  preGameChoice: { state: "known" as const, value: { kind: "none" as const } },
  interchangeableNames: { state: "known" as const, value: ["Archive Captain"] },
  commanderPermissions: { state: "known" as const, value: [] },
  basicLandTypes: { state: "known" as const, value: [] },
  pairing: { state: "known" as const, value: [] },
  copyPermission: { state: "known" as const, value: { kind: "default-single" as const } },
  companionPredicateInputs: {
    manaValue: { state: "known" as const, value: 4 },
    manaCosts: { state: "known" as const, value: ["{2}{W}{U}"] },
    typeLines: { state: "known" as const, value: ["Legendary Creature — Human Advisor"] },
    oracleTexts: { state: "known" as const, value: ["Vigilance"] },
    companionCondition: { state: "known" as const, value: null },
  },
};

describe("Commander catalog legality projection", () => {
  it("accepts a complete, versioned provider-neutral projection", () => {
    expect(commanderCatalogLegalityProjectionSchema.parse(projection)).toEqual(projection);
  });

  it("preserves explicit unknown source state", () => {
    const result = commanderCatalogLegalityProjectionSchema.parse({
      ...projection,
      interchangeableNames: { state: "unknown", reason: "not-in-source" },
      producedMana: { state: "unknown", reason: "not-in-source" },
    });

    expect(result.interchangeableNames.state).toBe("unknown");
    expect(result.producedMana.state).toBe("unknown");
  });

  it("rejects duplicate face indexes and incomplete known interchangeability", () => {
    expect(() => commanderCatalogLegalityProjectionSchema.parse({
      ...projection,
      characteristics: [...projection.characteristics, projection.characteristics[0]],
    })).toThrow(/face indexes/i);

    expect(() => commanderCatalogLegalityProjectionSchema.parse({
      ...projection,
      interchangeableNames: { state: "known", value: ["Different Name"] },
    })).toThrow(/canonical English name/i);
  });
});
