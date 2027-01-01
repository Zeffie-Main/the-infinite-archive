import { expect, type Page, test } from "@playwright/test";

const PAGE_EDGE = 48;
const binderId = "11111111-1111-4111-8111-111111111111";
const deckId = "22222222-2222-4222-8222-222222222222";

const binder = {
  collectionId: binderId,
  displayName: "Alpha Binder",
  accentColor: null,
  coverImage: null,
  kind: "manual",
  activeSnapshotId: null,
  totalLots: 0,
  totalQuantity: 0,
  currentValue: { state: "unknown", reason: "no-price", pricedLots: 0, pricedQuantity: 0 },
};

const deck = {
  kind: "registered-deck",
  id: deckId,
  displayName: "Registered Deck",
  quantity: 1,
  builtVersionId: "33333333-3333-4333-8333-333333333333",
  currentVersionId: "33333333-3333-4333-8333-333333333333",
};

async function expectLeftEdge(page: Page, selector: string) {
  const box = await page.locator(selector).first().boundingBox();
  expect(box, `${selector} is visible`).not.toBeNull();
  expect(Math.abs(box!.x - PAGE_EDGE), `${selector} left edge`).toBeLessThanOrEqual(1);
  const mainLeft = await page.locator("main").evaluate((element) => element.getBoundingClientRect().left);
  expect(Math.abs(mainLeft - PAGE_EDGE), "main left edge").toBeLessThanOrEqual(1);
}

test("page content starts at the 48 px page edge on Cards, Collections, Decks and Wishlist at 1600 px", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1600, height: 950 });
  await page.route(
    (url) => url.pathname === "/api/collection/named/collections",
    (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ state: "available", collections: [binder] }),
      }),
  );
  await page.route(
    (url) => url.pathname === "/api/physical/locations",
    (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          state: "available",
          sourceHeads: [],
          ownedQuantity: 1,
          binderQuantity: 0,
          registeredQuantity: 1,
          locations: [deck],
        }),
      }),
  );
  await page.route(
    (url) => url.pathname === "/api/decks",
    (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ decks: [] }),
      }),
  );

  await page.goto("/#cards");
  await expect(page.locator(".cards-screen .page-tabs")).toBeVisible();
  await expectLeftEdge(page, ".cards-screen .page-tabs");
  await expectLeftEdge(page, ".topbar .brand");

  await page.goto("/#collection");
  await expect(page.locator(".collection-overview .page-tabs")).toBeVisible();
  await expectLeftEdge(page, ".collection-overview .page-tabs");

  await page.goto("/#decks");
  await expect(page.locator(".decks-screen .page-tabs")).toBeVisible();
  await expectLeftEdge(page, ".decks-screen .page-tabs");

  await page.goto("/#wishlist");
  await expect(page.locator(".wishlist-screen")).toBeVisible();
  await expectLeftEdge(page, ".wishlist-screen");
});
