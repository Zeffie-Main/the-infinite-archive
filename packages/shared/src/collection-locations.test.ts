import { expect, it } from "vitest";
import { collectionLocationOverviewSchema } from "./collection-locations.js";
import { collectionLocationCardsQuerySchema, collectionLocationCardsSchema } from "./collection-location-detail.js";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const overview = {
  state: "available",
  sourceHeads: [{ collectionId: id(1), activeSnapshotId: "head" }],
  ownedQuantity: 3,
  binderQuantity: 1,
  registeredQuantity: 2,
  locations: [
    { kind: "binder", id: id(1), displayName: "Binder", quantity: 1, activeSnapshotId: "head" },
    {
      kind: "registered-deck",
      id: id(2),
      displayName: "Deck",
      quantity: 2,
      builtVersionId: id(3),
      currentVersionId: id(3),
    },
  ],
};
it("checks current ownership without ledger metadata or an exception for bad totals", () => {
  expect(collectionLocationOverviewSchema.parse(overview)).toEqual(overview);
  for (const changed of [
    { ...overview, ownedQuantity: 4 },
    { ...overview, binderQuantity: 2 },
    { ...overview, registeredQuantity: 1 },
    { ...overview, sourceHeads: [] },
    { ...overview, sourceHeads: [{ collectionId: id(1), activeSnapshotId: "old" }] },
    { ...overview, ledgerNotice: "Ignore totals", ownedQuantity: 4 },
  ])
    expect(collectionLocationOverviewSchema.safeParse(changed).success).toBe(false);
  expect(
    collectionLocationOverviewSchema.parse({
      ...overview,
      sourceHeads: [],
      ownedQuantity: 0,
      binderQuantity: 0,
      registeredQuantity: 0,
      locations: [],
    }),
  ).toMatchObject({ ownedQuantity: 0 });
});

const card = {
  lotId: id(4),
  originCollectionId: id(2),
  originCollectionName: "Deck",
  originSnapshotId: "head",
  ownedQuantity: 2,
  locationQuantity: 2,
  name: null,
  oracleId: null,
  printingId: null,
  finish: null,
  language: null,
  setCode: null,
  collectorNumber: null,
  assignments: [{ entryId: id(5), board: "mainboard", quantity: 1 }],
  surplusQuantity: 1,
};
const detail = {
  state: "available",
  kind: "registered-deck",
  locationId: id(2),
  displayName: "Deck",
  sourceHeadsSha256: "a".repeat(64),
  sourceHeads: [{ collectionId: id(2), activeSnapshotId: "head" }],
  registration: { builtVersionId: id(3), currentVersionId: id(3) },
  offset: 0,
  limit: 60,
  query: "",
  totalLots: 1,
  matchedLots: 1,
  locationQuantity: 2,
  matchedQuantity: 2,
  items: [card],
};
it("keeps exact lot facts and source-head, assignment and pagination checks", () => {
  expect(collectionLocationCardsSchema.parse(detail)).toEqual(detail);
  expect(collectionLocationCardsSchema.parse({ state: "stale" })).toEqual({ state: "stale" });
  for (const changed of [
    { ...detail, sourceHeads: [{ collectionId: id(2), activeSnapshotId: "old" }] },
    { ...detail, items: [{ ...card, surplusQuantity: 2 }] },
    { ...detail, items: [card, card], totalLots: 2, matchedLots: 2 },
    { ...detail, offset: 60 },
    { ...detail, registration: { ...detail.registration, protected: null } },
  ])
    expect(collectionLocationCardsSchema.safeParse(changed).success).toBe(false);
  const query = { offset: 0, limit: 60, query: "", expectedSourceHeadsSha256: "a".repeat(64) };
  expect(collectionLocationCardsQuerySchema.parse(query)).toEqual(query);
});
