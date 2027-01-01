import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { oracleCardSchema, printingSchema } from "./cards.js";
import { catalogExplorerFiltersSchema, collectionExplorerFiltersSchema } from "./explorer-filters.js";
import { moneySchema } from "./money.js";
import { formatValidationError } from "./validation.js";

const fixtures = new URL("../../../data/fixtures/card-contracts/", import.meta.url);
const readFixture = async (name: string) => JSON.parse(await readFile(new URL(name, fixtures), "utf8")) as unknown;

describe("shared card contracts", () => {
  it("validates a multiface Oracle identity with explicit unknown facts", async () => {
    const result = oracleCardSchema.safeParse(await readFixture("multiface-oracle-card.json"));
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.faces).toHaveLength(2);
      expect(result.data.faces[1]?.manaCost).toEqual({
        state: "unknown",
        reason: "not-applicable",
      });
    }
  });

  it("preserves text collector numbers, finishes, language, decimals, and unknown prices", async () => {
    const result = printingSchema.safeParse(await readFixture("printing-variants.json"));
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.collectorNumber).toBe("001★");
      expect(result.data.rarity).toEqual({ state: "known", value: "rare" });
      expect(result.data.setName).toBe("Test Fixture Set");
      expect(result.data.finishes).toEqual(["nonfoil", "foil", "etched"]);
      expect(result.data.language).toBe("ja");
      expect(result.data.images[0]).toMatchObject({
        faceIndex: -1,
        status: "highres_scan",
        smallUri: { state: "known" },
      });
      expect(result.data.prices[0]?.price).toMatchObject({
        state: "known",
        value: { amount: "12.3400", currency: "USD" },
      });
      expect(result.data.prices[1]?.price).toEqual({
        state: "unknown",
        reason: "not-in-source",
      });
      expect(result.data.prices[1]?.currency).toBe("USD");
    }
  });

  it("rejects numeric, signed, and over-precision money amounts", () => {
    for (const amount of [12.34, "-1.00", "1.123456789"]) {
      expect(moneySchema.safeParse({ amount, currency: "USD" }).success).toBe(false);
    }
  });

  it("rejects a known amount whose currency conflicts with its observation slot", async () => {
    const printing = (await readFixture("printing-variants.json")) as {
      prices: Array<Record<string, unknown>>;
    } & Record<string, unknown>;
    const prices = printing.prices.map((price, index) => (index === 0 ? { ...price, currency: "EUR" } : price));
    expect(printingSchema.safeParse({ ...printing, prices }).success).toBe(false);
  });

  it("returns path-specific messages for malformed records", async () => {
    const card = (await readFixture("multiface-oracle-card.json")) as Record<string, unknown>;
    const result = oracleCardSchema.safeParse({ ...card, oracleId: "not-a-uuid", faces: [] });
    expect(result.success).toBe(false);
    if (!result.success) {
      const message = formatValidationError(result.error);
      expect(message).toContain("oracleId:");
      expect(message).toContain("faces:");
    }
  });

  it("rejects duplicate finishes instead of overstating availability", async () => {
    const printing = (await readFixture("printing-variants.json")) as Record<string, unknown>;
    const result = printingSchema.safeParse({ ...printing, finishes: ["foil", "foil"] });
    expect(result.success).toBe(false);
    if (!result.success) expect(formatValidationError(result.error)).toContain("Finishes must be unique");
  });

  it("preserves a provider object with no listed purchasable finish", async () => {
    const printing = (await readFixture("printing-variants.json")) as Record<string, unknown>;
    const result = printingSchema.safeParse({ ...printing, finishes: [], prices: [] });
    expect(result.success).toBe(true);
  });

  it("rejects insecure and duplicate printing image references", async () => {
    const printing = (await readFixture("printing-variants.json")) as Record<string, unknown> & {
      images: Array<Record<string, unknown>>;
    };
    const insecure = {
      ...printing,
      images: [
        {
          ...printing.images[0],
          smallUri: { state: "known", value: "http://cards.example.test/card.jpg" },
        },
      ],
    };
    expect(printingSchema.safeParse(insecure).success).toBe(false);
    expect(printingSchema.safeParse({ ...printing, images: [printing.images[0], printing.images[0]] }).success).toBe(
      false,
    );
  });

  it("validates bounded Collection explorer filters without coercing unknown values", () => {
    expect(
      collectionExplorerFiltersSchema.safeParse([
        { kind: "quantity", operator: "gt", value: 1 },
        { kind: "finish", value: "foil" },
        { kind: "language", value: "ja" },
        { kind: "condition", value: "near_mint" },
        { kind: "purchase-price", operator: "lt", value: "10.00" },
        {
          kind: "commander-color",
          context: { commanderOracleIds: ["10000000-0000-4000-8000-000000000001"] },
          match: "any",
          outcomes: ["within", "unknown"],
        },
      ]).success,
    ).toBe(true);
    expect(
      collectionExplorerFiltersSchema.safeParse([{ kind: "purchase-price", operator: "lt", value: "-1" }]).success,
    ).toBe(false);
    expect(collectionExplorerFiltersSchema.safeParse([{ kind: "quantity", operator: "gte", value: 1 }]).success).toBe(
      false,
    );
    expect(collectionExplorerFiltersSchema.safeParse([{ kind: "language", value: "unknown" }]).success).toBe(false);
  });

  it("validates sourced Catalog explorer filters and rejects unsupported values", () => {
    expect(
      catalogExplorerFiltersSchema.safeParse([
        { kind: "language", value: "ja" },
        { kind: "finish", value: "foil" },
        { kind: "rarity", value: "mythic" },
        { kind: "set", value: "FDN" },
        { kind: "color-count", value: 2 },
        { kind: "price", operator: "lt", value: "10.00" },
        { kind: "price", operator: "gte", value: "5.00" },
        { kind: "price", operator: "lte", value: "20.00" },
        { kind: "color-identity", mode: "at-most", colors: ["W", "U"] },
        { kind: "color", mode: "including", colors: ["W", "U"], maxColors: 4 },
        { kind: "type-line", value: "Creature" },
        { kind: "oracle-text", value: "Flying" },
        { kind: "mana-cost", value: "{W}" },
        {
          kind: "commander-legality",
          context: {
            commanderOracleIds: ["10000000-0000-4000-8000-000000000001", "10000000-0000-4000-8000-000000000002"],
          },
          match: "any",
          outcomes: ["legal", "unknown", "unsupported"],
        },
      ]).success,
    ).toBe(true);
    expect(
      catalogExplorerFiltersSchema.safeParse([{ kind: "color-identity", mode: "commander", colors: ["W"] }]).success,
    ).toBe(false);
    expect(catalogExplorerFiltersSchema.safeParse([{ kind: "color-count", value: 6 }]).success).toBe(false);
    expect(
      catalogExplorerFiltersSchema.safeParse([{ kind: "color", mode: "exact", colors: ["W"], maxColors: 6 }]).success,
    ).toBe(false);
    expect(catalogExplorerFiltersSchema.safeParse([{ kind: "color", mode: "exact", colors: ["W"] }]).success).toBe(
      false,
    );
    expect(
      catalogExplorerFiltersSchema.safeParse([
        {
          kind: "commander-legality",
          context: {
            commanderOracleIds: ["10000000-0000-4000-8000-000000000001", "10000000-0000-4000-8000-000000000001"],
          },
          match: "any",
          outcomes: ["legal"],
        },
      ]).success,
    ).toBe(false);
    expect(
      catalogExplorerFiltersSchema.safeParse([
        {
          kind: "commander-color",
          context: { commanderOracleIds: ["10000000-0000-4000-8000-000000000001"] },
          match: "all",
          outcomes: ["within", "unknown"],
        },
      ]).success,
    ).toBe(false);
  });

  it("validates booster filters in Catalog, Collection, any-of and negated forms", () => {
    const boosterValues = ["regular", "collector", "not-in-boosters", "unknown"] as const;
    for (const value of boosterValues) {
      for (const schema of [catalogExplorerFiltersSchema, collectionExplorerFiltersSchema]) {
        expect(schema.safeParse([{ kind: "booster", value }]).success).toBe(true);
        expect(schema.safeParse([{ kind: "booster", value, negated: true }]).success).toBe(true);
        expect(
          schema.safeParse([
            {
              kind: "any-of",
              branches: [[{ kind: "booster", value }], [{ kind: "booster", value: "unknown" }]],
            },
          ]).success,
        ).toBe(true);
      }
    }
    expect(catalogExplorerFiltersSchema.safeParse([{ kind: "booster", value: "play" }]).success).toBe(false);
    expect(collectionExplorerFiltersSchema.safeParse([{ kind: "booster", value: "other" }]).success).toBe(false);
  });
});
