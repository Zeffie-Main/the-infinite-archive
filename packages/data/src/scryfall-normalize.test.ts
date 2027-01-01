import { describe, expect, it } from "vitest";
import { normalizeScryfallCard } from "./scryfall-normalize.js";

const source = {
  schemaVersion: 1 as const,
  snapshotId: "90000000-0000-4000-8000-000000000001",
  provider: "scryfall",
  feed: "all_cards",
  providerUpdatedAt: { state: "known" as const, value: "2026-09-18T00:00:00.000Z" },
  retrievedAt: "2026-09-18T00:00:00.000Z",
  contentSha256: "a".repeat(64),
  sourceSchema: "scryfall-card-object-v7",
};

const base = {
  object: "card" as const,
  id: "90000000-0000-4000-8000-000000000002",
  oracle_id: "90000000-0000-4000-8000-000000000003",
  name: "Fixture Front // Fixture Back",
  layout: "transform",
  color_identity: ["W", "B"],
  image_status: "highres_scan",
  set: "tst",
  set_name: "Text Fixture Set",
  collector_number: "1",
  lang: "ja",
  released_at: "2026-09-18",
  rarity: "common",
  finishes: ["nonfoil"],
  games: ["paper"],
  prices: {},
};

describe("Scryfall text-box normalization", () => {
  it("keeps reversible-card textless state on its exact logical face", () => {
    const result = normalizeScryfallCard(
      {
        ...base,
        layout: "reversible_card",
        card_faces: [
          {
            name: "Fixture Front",
            mana_cost: "{W}",
            type_line: "Creature — Fixture",
            oracle_text: "Front oracle",
            textless: true,
            flavor_text: "",
            colors: ["W"],
          },
          {
            name: "Fixture Back",
            mana_cost: "{B}",
            type_line: "Creature — Fixture",
            oracle_text: "Back oracle",
            printed_text: "Localized line one\nLocalized line two",
            flavor_text: "Back flavor",
            colors: ["B"],
          },
        ],
      },
      source,
    );

    expect(result.printing.textFaces).toEqual([
      { faceIndex: 0, printedText: { state: "known", value: "" }, flavorText: { state: "known", value: "" } },
      {
        faceIndex: 1,
        printedText: { state: "known", value: "Localized line one\nLocalized line two" },
        flavorText: { state: "known", value: "Back flavor" },
      },
    ]);
  });

  it("keeps split logical text faces distinct when they share one root image", () => {
    const result = normalizeScryfallCard(
      {
        ...base,
        id: "90000000-0000-4000-8000-000000000004",
        layout: "split",
        lang: "en",
        image_uris: {
          small: "https://cards.scryfall.io/small/front/9/0/90000000-0000-4000-8000-000000000004.jpg",
          normal: "https://cards.scryfall.io/normal/front/9/0/90000000-0000-4000-8000-000000000004.jpg",
        },
        card_faces: [
          {
            name: "Fixture Front",
            mana_cost: "{W}",
            type_line: "Instant",
            oracle_text: "Front oracle",
            flavor_text: "First printing flavor",
            colors: ["W"],
          },
          { name: "Fixture Back", mana_cost: "{B}", type_line: "Instant", oracle_text: "Back oracle", colors: ["B"] },
        ],
      },
      source,
    );

    expect(result.printing.images.map((image) => image.faceIndex)).toEqual([-1]);
    expect(result.printing.textFaces).toEqual([
      {
        faceIndex: 0,
        printedText: { state: "unknown", reason: "not-applicable" },
        flavorText: { state: "known", value: "First printing flavor" },
      },
      {
        faceIndex: 1,
        printedText: { state: "unknown", reason: "not-applicable" },
        flavorText: { state: "known", value: "" },
      },
    ]);
  });
});

describe("Scryfall reversible-card Oracle identity", () => {
  const reversibleOracleId = "90000000-0000-4000-8000-000000000010";

  it("resolves the one Oracle identity carried by every face", () => {
    const result = normalizeScryfallCard(
      {
        ...base,
        oracle_id: undefined,
        layout: "reversible_card",
        card_faces: [
          { name: "Fixture Front", oracle_id: reversibleOracleId, type_line: "Creature — Fixture" },
          { name: "Fixture Back", oracle_id: reversibleOracleId, type_line: "Creature — Fixture" },
        ],
      },
      source,
    );

    expect(result.printing.oracleId).toEqual({ state: "known", value: reversibleOracleId });
    expect(result.oracleCard?.oracleId).toBe(reversibleOracleId);
    expect(result.printing.oracleId).not.toHaveProperty("detail");
  });

  it("stays unknown when the faces disagree on the Oracle identity", () => {
    const result = normalizeScryfallCard(
      {
        ...base,
        oracle_id: undefined,
        layout: "reversible_card",
        card_faces: [
          { name: "Fixture Front", oracle_id: reversibleOracleId, type_line: "Creature — Fixture" },
          {
            name: "Fixture Back",
            oracle_id: "90000000-0000-4000-8000-000000000011",
            type_line: "Creature — Fixture",
          },
        ],
      },
      source,
    );

    expect(result.printing.oracleId).toEqual({
      state: "unknown",
      reason: "not-in-source",
      detail: "Reversible card faces disagree on the Oracle identity.",
    });
    expect(result.oracleCard).toBeUndefined();
  });

  it("keeps a real token unknown", () => {
    const result = normalizeScryfallCard({ ...base, layout: "token" }, source);

    expect(result.printing.oracleId).toEqual({ state: "unknown", reason: "not-applicable" });
    expect(result.oracleCard).toBeUndefined();
  });
});

describe("Scryfall flavor-name normalization", () => {
  it("keeps a card-level flavor name as its own printing fact and search alias", () => {
    const result = normalizeScryfallCard(
      {
        ...base,
        name: "The Great Henge",
        flavor_name: "The Banyan Tree",
        lang: "en",
        layout: "normal",
      },
      source,
    );

    expect(result.printing.name).toBe("The Great Henge");
    expect(result.flavorName).toBe("The Banyan Tree");
    expect(result.flavorAliases).toEqual([{ faceIndex: -1, name: "The Banyan Tree" }]);
  });

  it("keeps per-face flavor names for double-faced cards and joins the display name", () => {
    const result = normalizeScryfallCard(
      {
        ...base,
        layout: "reversible_card",
        card_faces: [
          { name: "Fixture Front", type_line: "Creature — Fixture", flavor_name: "Front Flavor" },
          { name: "Fixture Back", type_line: "Creature — Fixture", flavor_name: "Back Flavor" },
        ],
      },
      source,
    );

    expect(result.flavorName).toBe("Front Flavor // Back Flavor");
    expect(result.flavorAliases).toEqual([
      { faceIndex: 0, name: "Front Flavor" },
      { faceIndex: 1, name: "Back Flavor" },
    ]);
  });

  it("adds no flavor facts when the source omits flavor_name", () => {
    const result = normalizeScryfallCard({ ...base, lang: "en" }, source);

    expect(result.flavorName).toBeUndefined();
    expect(result.flavorAliases).toEqual([]);
  });
});

describe("Scryfall price normalization", () => {
  it("omits evidence-free null prices while preserving every known finish and currency", () => {
    const result = normalizeScryfallCard(
      {
        ...base,
        finishes: ["nonfoil", "foil", "etched"],
        prices: {
          usd: null,
          usd_foil: "12.3400",
          usd_etched: null,
          eur: null,
          eur_foil: "11.00",
        },
      },
      source,
    );

    expect(result.printing.prices).toEqual([
      expect.objectContaining({
        finish: "foil",
        currency: "USD",
        price: { state: "known", value: { amount: "12.3400", currency: "USD" } },
      }),
      expect.objectContaining({
        finish: "foil",
        currency: "EUR",
        price: { state: "known", value: { amount: "11.00", currency: "EUR" } },
      }),
    ]);
  });
});
