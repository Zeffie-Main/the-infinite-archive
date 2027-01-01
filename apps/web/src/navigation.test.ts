import { describe, expect, it } from "vitest";
import {
  cardHash,
  cardPrintingHash,
  collectionDecksHash,
  collectionLotHash,
  collectionDeckHash,
  collectionMainHash,
  collectionMainLotHash,
  collectionOverviewHash,
  deckHash,
  deckPrintingHash,
  namedCollectionHash,
  namedCollectionLotHash,
  parseAppRoute,
  parseSettingsSection,
  preconExploreHash,
  preconPrintingHash,
  ruleBookGlossaryHash,
  ruleBookHash,
  ruleBookRuleHash,
  ruleBookTopicHash,
  tradeHash,
  tradesHash,
  wishlistHash,
  wishlistPrintingHash,
} from "./navigation.js";

const deckId = "10000000-0000-4000-8000-000000000001";
const printingId = "20000000-0000-4000-8000-000000000002";
const lotId = "30000000-0000-4000-8000-000000000003";
const entryId = "40000000-0000-4000-8000-000000000004";
const collectionId = "50000000-0000-4000-8000-000000000005";

describe("URL-backed app navigation", () => {
  it("round-trips exact printing, inventory-lot, collection, and deck identities", () => {
    expect(parseAppRoute(cardHash(deckId))).toEqual({ view: "cards", oracleId: deckId });
    expect(parseAppRoute(cardHash(deckId, printingId))).toEqual({
      view: "cards",
      oracleId: deckId,
      selectedPrintingId: printingId,
    });
    expect(parseAppRoute(cardPrintingHash(printingId))).toEqual({ view: "cards", printingId });
    expect(parseAppRoute(deckHash(deckId))).toEqual({ view: "decks", deckId });
    expect(parseAppRoute(deckPrintingHash(deckId, printingId))).toEqual({ view: "decks", deckId, printingId });
    expect(parseAppRoute(deckPrintingHash(deckId, printingId, entryId))).toEqual({
      view: "decks",
      deckId,
      printingId,
      entryId,
    });
  });

  it("routes a precon before the saved-deck UUID branch and round-trips its slug", () => {
    expect(preconExploreHash("star-trek_TST")).toBe("#decks/explore/star-trek_TST");
    expect(parseAppRoute("#decks/explore/star-trek_TST")).toEqual({ view: "decks", preconId: "star-trek_TST" });
    // The same segment contains characters that are not a canonical UUID, so it
    // must not be dropped as a malformed saved-deck identity.
    expect(parseAppRoute("#decks/explore/not-a-uuid")).toEqual({ view: "decks", preconId: "not-a-uuid" });
    expect(parseAppRoute("#decks/explore/a%20b")).toEqual({ view: "decks", preconId: "a b" });
    expect(preconExploreHash()).toBe("#decks/explore");
    expect(parseAppRoute("#decks/explore/")).toEqual({ view: "decks", explore: true });
    expect(parseAppRoute("#decks/explore/%E0%A4%A")).toEqual({ view: "decks", explore: true });
    expect(parseAppRoute(deckHash(deckId))).toEqual({ view: "decks", deckId });
  });

  it("keeps the open precon under its card-details route", () => {
    expect(parseAppRoute(preconPrintingHash("star-trek_TST", printingId))).toEqual({
      view: "decks",
      preconId: "star-trek_TST",
      printingId,
    });
    expect(parseAppRoute(preconPrintingHash("star-trek_TST", printingId, entryId))).toEqual({
      view: "decks",
      preconId: "star-trek_TST",
      printingId,
      entryId,
    });
    expect(preconPrintingHash("a b", printingId)).toBe(`#decks/explore/a%20b/printing/${printingId}`);
  });

  it("keeps a deck's Collections origin so Back can return to the Decks tab", () => {
    expect(parseAppRoute(collectionDeckHash(deckId))).toEqual({ view: "decks", deckId, fromCollection: true });
    expect(parseAppRoute(`${deckPrintingHash(deckId, printingId, entryId)}&from=collection`)).toEqual({
      view: "decks",
      deckId,
      printingId,
      entryId,
      fromCollection: true,
    });
    expect(parseAppRoute(deckPrintingHash(deckId, printingId, entryId, true))).toEqual({
      view: "decks",
      deckId,
      printingId,
      entryId,
      fromCollection: true,
    });
    expect(parseAppRoute(deckPrintingHash(deckId, printingId, undefined, true))).toEqual({
      view: "decks",
      deckId,
      printingId,
      fromCollection: true,
    });
    expect(parseAppRoute(deckHash(deckId))).toEqual({ view: "decks", deckId });
    // Only the exact origin is retained; an unknown origin never changes Back.
    expect(parseAppRoute(`${deckHash(deckId)}?from=evil`)).toEqual({ view: "decks", deckId });
    expect(parseAppRoute("#decks?from=collection")).toEqual({ view: "decks" });
  });

  it("defaults the Collection tab to the overview and honours explicit scopes", () => {
    expect(collectionOverviewHash()).toBe("#collection");
    expect(parseAppRoute("#collection")).toEqual({ view: "collection", scope: "overview" });
    expect(parseAppRoute(collectionOverviewHash())).toEqual({ view: "collection", scope: "overview" });
    expect(parseAppRoute(collectionMainHash())).toEqual({ view: "collection", scope: "main" });
    expect(parseAppRoute("#collection/new")).toEqual({ view: "collection", scope: "new" });
    expect(collectionDecksHash()).toBe("#collection/decks");
    expect(parseAppRoute(collectionDecksHash())).toEqual({ view: "collection", scope: "decks" });
    // The legacy explicit Main-lot URL keeps the primary-collection meaning.
    expect(parseAppRoute(collectionLotHash(lotId))).toEqual({ view: "collection", scope: "main", lotId });
    expect(parseAppRoute(collectionMainLotHash(lotId))).toEqual({ view: "collection", scope: "main", lotId });
    expect(parseAppRoute(namedCollectionHash(collectionId))).toEqual({
      view: "collection",
      scope: "named",
      collectionId,
    });
    expect(parseAppRoute(namedCollectionLotHash(collectionId, lotId))).toEqual({
      view: "collection",
      scope: "named",
      collectionId,
      lotId,
    });
  });

  it("normalizes scoped UUID case to the canonical public identity", () => {
    expect(parseAppRoute(`#collection/named/${collectionId.toUpperCase()}`)).toEqual({
      view: "collection",
      scope: "named",
      collectionId,
    });
    expect(parseAppRoute(`#collection/named/${collectionId.toUpperCase()}/lot/${lotId.toUpperCase()}`)).toEqual({
      view: "collection",
      scope: "named",
      collectionId,
      lotId,
    });
  });

  it("never silently resolves an unknown scoped Collection route to the primary collection", () => {
    expect(parseAppRoute("#collection/named")).toEqual({ view: "collection", scope: "overview" });
    expect(parseAppRoute("#collection/named/not-a-uuid")).toEqual({ view: "collection", scope: "overview" });
    expect(parseAppRoute("#collection/named/not-a-uuid/lot/not-a-uuid")).toEqual({
      view: "collection",
      scope: "overview",
    });
    expect(parseAppRoute("#collection/anything-else")).toEqual({ view: "collection", scope: "overview" });
  });

  it("keeps malformed detail identities out of application state", () => {
    expect(parseAppRoute("#cards/printing/not-a-uuid")).toEqual({ view: "cards" });
    expect(parseAppRoute("#cards/card/not-a-uuid")).toEqual({ view: "cards" });
    expect(parseAppRoute(`#cards/card/${deckId}?printing=not-a-uuid`)).toEqual({ view: "cards", oracleId: deckId });
    expect(parseAppRoute("#collection/lot/%E0%A4%A")).toEqual({ view: "collection", scope: "overview" });
    expect(parseAppRoute("#decks/not-a-uuid/printing/not-a-uuid")).toEqual({ view: "decks" });
    expect(parseAppRoute("#wishlist")).toEqual({ view: "wishlist" });
    expect(parseAppRoute("#wishlist/not-a-uuid")).toEqual({ view: "wishlist" });
    expect(parseAppRoute(wishlistHash(deckId))).toEqual({ view: "wishlist", wishlistId: deckId });
    expect(parseAppRoute(wishlistPrintingHash(deckId, printingId, deckId))).toEqual({
      view: "wishlist",
      wishlistId: deckId,
      printingId,
      entryId: deckId,
    });
    expect(parseAppRoute(`#wishlist/${deckId}/printing/not-a-uuid`)).toEqual({ view: "wishlist", wishlistId: deckId });
    expect(parseAppRoute(deckPrintingHash(deckId, printingId) + "?entry=not-a-uuid")).toEqual({
      view: "decks",
      deckId,
      printingId,
    });
  });

  it("routes trades and keeps a malformed trade id on the list", () => {
    expect(tradesHash()).toBe("#trades");
    expect(tradeHash(deckId)).toBe(`#trades/${deckId}`);
    expect(parseAppRoute("#trades")).toEqual({ view: "trades" });
    expect(parseAppRoute(tradesHash())).toEqual({ view: "trades" });
    expect(parseAppRoute(tradeHash(deckId))).toEqual({ view: "trades", tradeId: deckId });
    expect(parseAppRoute(tradeHash(deckId.toUpperCase()))).toEqual({ view: "trades", tradeId: deckId });
    expect(parseAppRoute("#trades/not-a-uuid")).toEqual({ view: "trades" });
    expect(parseAppRoute("#trades/%E0%A4%A")).toEqual({ view: "trades" });
    expect(parseAppRoute("#trades/")).toEqual({ view: "trades" });
  });

  it("lands on Home for an empty or unknown hash without hiding known screens", () => {
    expect(parseAppRoute("")).toEqual({ view: "home" });
    expect(parseAppRoute("#")).toEqual({ view: "home" });
    expect(parseAppRoute("#unknown")).toEqual({ view: "home" });
    expect(parseAppRoute("#?from=nowhere")).toEqual({ view: "home" });
    expect(parseAppRoute("#cards")).toEqual({ view: "cards" });
    expect(parseAppRoute("#cards/anything-else")).toEqual({ view: "cards" });
  });

  it("opens the rule book at a rule, topic, glossary or its start", () => {
    expect(parseAppRoute(ruleBookHash())).toEqual({ view: "rule-book" });
    expect(parseAppRoute("#rule-book")).toEqual({ view: "rule-book" });
    expect(parseAppRoute("#rule-book/702.19")).toEqual({
      view: "rule-book",
      target: { kind: "rule", number: "702.19" },
    });
    expect(parseAppRoute(ruleBookRuleHash("702.19b"))).toEqual({
      view: "rule-book",
      target: { kind: "rule", number: "702.19b" },
    });
    expect(parseAppRoute(ruleBookTopicHash("702"))).toEqual({
      view: "rule-book",
      target: { kind: "topic", number: "702" },
    });
    expect(parseAppRoute(ruleBookGlossaryHash())).toEqual({
      view: "rule-book",
      target: { kind: "glossary" },
    });
    expect(parseAppRoute(ruleBookGlossaryHash("Zone-Change Triggers"))).toEqual({
      view: "rule-book",
      target: { kind: "glossary", term: "Zone-Change Triggers" },
    });
    expect(parseAppRoute("#rule-book/glossary/Abandon")).toEqual({
      view: "rule-book",
      target: { kind: "glossary", term: "Abandon" },
    });
    expect(parseAppRoute("#rule-book/glossary/%E0%A4%A")).toEqual({
      view: "rule-book",
      target: { kind: "glossary" },
    });
    expect(parseAppRoute("#rule-book/not-a-rule")).toEqual({ view: "rule-book" });
    expect(parseAppRoute("#rule-book/%E0%A4%A")).toEqual({ view: "rule-book" });
  });
});

describe("parseSettingsSection", () => {
  it.each([
    ["#settings/card-data", "card-data"],
    ["#settings/backups", "backups"],
    ["#settings/collection-images", "collection-images"],
    ["#settings/storage", "storage"],
    ["#settings/rules", "rules"],
    ["#settings/display", "display"],
    ["#settings/about", "about"],
    ["#settings/cards-and-decks", "cards-and-decks"],
    ["#settings/local-ai", "local-ai"],
    ["#settings/unknown", "display"],
    ["#settings", "display"],
    ["#decks", null],
  ])("resolves %s", (hash, section) => {
    expect(parseSettingsSection(hash)).toBe(section);
  });
});
