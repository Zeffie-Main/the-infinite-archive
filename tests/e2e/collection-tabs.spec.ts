import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";

const overviewPath = "/api/collection/named/collections";
const physicalPath = "/api/physical/locations";
const binderId = "11111111-1111-4111-8111-111111111111";
const deckId = "22222222-2222-4222-8222-222222222222";
const versionId = "33333333-3333-4333-8333-333333333333";

const binder = {
  collectionId: binderId,
  displayName: "Alpha Binder",
  accentColor: null,
  coverImage: null,
  kind: "import",
  activeSnapshotId: "snapshot-alpha",
  totalLots: 1,
  totalQuantity: 3,
  currentValue: { state: "unknown", reason: "no-price", pricedLots: 0, pricedQuantity: 0 },
};

const deck = {
  kind: "registered-deck",
  id: deckId,
  displayName: "Registered Deck",
  quantity: 1,
  builtVersionId: versionId,
  currentVersionId: versionId,
};

function available(locations: Array<typeof deck>) {
  const registeredQuantity = locations.reduce((sum, location) => sum + location.quantity, 0);
  return {
    state: "available",
    sourceHeads: [],
    ownedQuantity: registeredQuantity,
    binderQuantity: 0,
    registeredQuantity,
    locations,
  };
}

async function mockCollections(
  page: Page,
  collections: Array<Omit<typeof binder, "currentValue"> & { currentValue: object }>,
  physical: ReturnType<typeof available> | { state: "unavailable"; reason: string },
  options: { physicalGate?: Promise<void> } = {},
) {
  await page.route(
    (url) => url.pathname === overviewPath,
    (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ state: "available", collections }),
      }),
  );
  await page.route(
    (url) => url.pathname === physicalPath,
    async (route) => {
      await options.physicalGate;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(physical),
      });
    },
  );
  await page.route(
    (url) => url.pathname.endsWith("/facts"),
    (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          versionId,
          priceSummary: { state: "complete", amount: "6.50", currency: "USD", pricedQuantity: 1, totalQuantity: 1 },
          facts: [],
        }),
      }),
  );
}

function viewportFor(testInfo: { project: { name: string } }) {
  const mobile = testInfo.project.name.includes("mobile");
  return mobile ? { name: "390px", width: 390, height: 844 } : { name: "desktop", width: 1280, height: 900 };
}

async function openOverview(page: Page, hash = "/#collection") {
  await page.goto(hash);
  await expect(page.locator(".collection-overview")).toBeVisible();
}

const newBinder = (page: Page) => page.getByRole("button", { name: "New binder", exact: true }).first();
const menuTrigger = (page: Page) => page.getByRole("button", { name: "Collection options", exact: true });
const locationTabs = (page: Page) => page.getByRole("group", { name: "Collection locations", exact: true });

async function expectActionRow(page: Page) {
  const binderButton = await newBinder(page).boundingBox();
  const menuButton = await menuTrigger(page).boundingBox();
  expect(binderButton).not.toBeNull();
  expect(menuButton).not.toBeNull();
  const gap = menuButton!.x - (binderButton!.x + binderButton!.width);
  expect(gap).toBeGreaterThanOrEqual(-0.5);
  expect(gap).toBeLessThanOrEqual(12);
  expect(Math.abs(menuButton!.y - binderButton!.y)).toBeLessThan(8);
  const dimensions = await page.evaluate(() => ({
    client: document.documentElement.clientWidth,
    scroll: document.documentElement.scrollWidth,
  }));
  expect(dimensions.scroll).toBeLessThanOrEqual(dimensions.client);
}

async function expectAxeClean(page: Page) {
  const violations = (await new AxeBuilder({ page }).include(".collection-overview").analyze()).violations;
  expect(violations.filter(({ impact }) => impact === "serious" || impact === "critical")).toEqual([]);
}

test("Collections tabs: no binders + no decks: no tabs, No Results and the text New binder control @mobile", async ({
  page,
}, testInfo) => {
  const viewport = viewportFor(testInfo);
  await page.setViewportSize(viewport);
  await mockCollections(page, [], available([]));
  await openOverview(page);

  await expect(locationTabs(page)).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "No binders yet", exact: true })).toBeVisible();
  await expect(newBinder(page)).toHaveText("New binder");
  await expect(newBinder(page).locator("svg")).toHaveCount(1);
  await expectActionRow(page);
  await expectAxeClean(page);
  await page.screenshot({ path: testInfo.outputPath(`row-1-${viewport.name}.png`), fullPage: true });
});

test("Collections tabs: binder + no decks: no tabs and the icon-only New binder control @mobile", async ({
  page,
}, testInfo) => {
  const viewport = viewportFor(testInfo);
  await page.setViewportSize(viewport);
  await mockCollections(page, [binder], available([]));
  await openOverview(page);

  await expect(locationTabs(page)).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Alpha Binder", exact: true })).toBeVisible();
  await expect(newBinder(page)).toHaveText("");
  await expect(newBinder(page).locator("svg")).toHaveCount(1);
  await expectActionRow(page);
  await expectAxeClean(page);
  await page.screenshot({ path: testInfo.outputPath(`row-2-${viewport.name}.png`), fullPage: true });
});

test("Collections tabs: binder + decks: tabs and the icon-only New binder control @mobile", async ({
  page,
}, testInfo) => {
  const viewport = viewportFor(testInfo);
  await page.setViewportSize(viewport);
  await mockCollections(page, [binder], available([deck]));
  await openOverview(page);

  const tabs = locationTabs(page);
  await expect(tabs).toBeVisible();
  await expect(tabs.getByRole("button", { name: "Binders", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(tabs.getByRole("button", { name: "Decks", exact: true })).toHaveAttribute("aria-pressed", "false");
  await expect(newBinder(page)).toHaveText("");
  await expect(newBinder(page).locator("svg")).toHaveCount(1);
  await expectActionRow(page);
  await expectAxeClean(page);
  await page.screenshot({ path: testInfo.outputPath(`row-3-${viewport.name}.png`), fullPage: true });
});

test("Collections tabs: no binders + decks: tabs, No Results on Binders and the deck on Decks @mobile", async ({
  page,
}, testInfo) => {
  const viewport = viewportFor(testInfo);
  await page.setViewportSize(viewport);
  await mockCollections(page, [], available([deck]));
  await openOverview(page);

  const tabs = locationTabs(page);
  await expect(tabs).toBeVisible();
  await expect(tabs.getByRole("button", { name: "Binders", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("heading", { name: "No binders yet", exact: true })).toBeVisible();
  await expect(newBinder(page)).toHaveText("New binder");
  await expect(newBinder(page).locator("svg")).toHaveCount(1);
  await expectActionRow(page);
  await expectAxeClean(page);

  await tabs.getByRole("button", { name: "Decks", exact: true }).click();
  await expect(tabs.getByRole("button", { name: "Decks", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("region", { name: "Registered decks", exact: true })).toContainText("Registered Deck");
  await expect(page.getByRole("heading", { name: "No binders yet", exact: true })).toHaveCount(0);
  await expectAxeClean(page);
  await page.screenshot({ path: testInfo.outputPath(`row-4-${viewport.name}.png`), fullPage: true });
});

test("Collections tabs: unavailable copy locations keep Decks reachable with a plain message @mobile", async ({
  page,
}, testInfo) => {
  const viewport = viewportFor(testInfo);
  await page.setViewportSize(viewport);
  await mockCollections(page, [], { state: "unavailable", reason: "catalog-reader-required" });
  await openOverview(page);

  const tabs = locationTabs(page);
  await expect(tabs).toBeVisible();
  await expect(tabs.getByRole("button", { name: "Binders", exact: true })).toHaveAttribute("aria-pressed", "true");
  await tabs.getByRole("button", { name: "Decks", exact: true }).click();
  await expect(tabs.getByRole("button", { name: "Decks", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("heading", { name: "Registered decks are unavailable", exact: true })).toBeVisible();
  await expect(page.getByRole("region", { name: "Registered decks", exact: true })).toContainText(
    "cannot be listed until copy locations can be read",
  );

  await tabs.getByRole("button", { name: "Binders", exact: true }).click();
  await expect(tabs.getByRole("button", { name: "Binders", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(tabs.getByRole("button", { name: "Decks", exact: true })).toBeVisible();
  await tabs.getByRole("button", { name: "Decks", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Registered decks are unavailable", exact: true })).toBeVisible();
  await expectAxeClean(page);
  await page.screenshot({ path: testInfo.outputPath(`unavailable-${viewport.name}.png`), fullPage: true });
});

test("Collections tabs: a Decks route never flashes Binders while copy locations load @mobile", async ({
  page,
}, testInfo) => {
  const viewport = viewportFor(testInfo);
  await page.setViewportSize(viewport);
  let releasePhysical!: () => void;
  const physicalGate = new Promise<void>((resolve) => {
    releasePhysical = resolve;
  });
  await mockCollections(page, [binder], available([deck]), { physicalGate });
  await openOverview(page, "/#collection/decks");

  await expect(page.getByRole("status").filter({ hasText: "Loading registered decks" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Alpha Binder", exact: true })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "No binders yet", exact: true })).toHaveCount(0);
  await expect(locationTabs(page)).toHaveCount(0);

  releasePhysical();
  const tabs = locationTabs(page);
  await expect(tabs).toBeVisible();
  await expect(tabs.getByRole("button", { name: "Decks", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("region", { name: "Registered decks", exact: true })).toContainText("Registered Deck");
  await expect(page.getByRole("link", { name: "Alpha Binder", exact: true })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "No binders yet", exact: true })).toHaveCount(0);
  await expectAxeClean(page);
  await page.screenshot({ path: testInfo.outputPath(`loading-decks-${viewport.name}.png`), fullPage: true });
});

test("Collections overview box: totals, breakdown and links by keyboard", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const bravoId = "44444444-4444-4444-8444-444444444444";
  const known = (amount: string) => ({ state: "known", amount, currency: "USD", pricedLots: 1, pricedQuantity: 1 });
  const none = { quantity: 0, value: "0.00" };
  const color = { white: none, blue: none, black: none, red: none, multicolor: none, colorless: none, other: none };
  const type = { instant: none, sorcery: none, artifact: none, enchantment: none, planeswalker: none, other: none };
  await mockCollections(
    page,
    [
      { ...binder, currentValue: known("90.00") },
      { ...binder, collectionId: bravoId, displayName: "Bravo Binder", totalQuantity: 2, currentValue: known("0.10") },
    ],
    available([deck]),
  );
  let breakdownFails = true;
  let valueTrendParams: URLSearchParams | undefined;
  await page.route(
    (url) => url.pathname === "/api/price-history/collection",
    (route) => {
      valueTrendParams = new URL(route.request().url()).searchParams;
      return route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({
          currency: "USD",
          points: [
            { day: "2026-11-26", knownValue: "85.00", pricedCopies: 5, unpricedCopies: 0 },
            { day: "2026-12-01", knownValue: "90.10", pricedCopies: 5, unpricedCopies: 0 },
          ],
        }),
      });
    },
  );
  await page.route("**/api/collection/named/overview-breakdown", (route) =>
    breakdownFails
      ? route.fulfill({ status: 500, contentType: "application/json", body: '{"error":"Internal Server Error"}' })
      : route.fulfill({
          contentType: "application/json",
          body: JSON.stringify({
            state: "available",
            color: { ...color, green: { quantity: 5, value: "90.10" } },
            type: { ...type, creature: { quantity: 4, value: "90.00" }, land: { quantity: 1, value: "0.10" } },
            rarity: { mythic: none, rare: { quantity: 5, value: "90.10" }, uncommon: none, common: none, other: none },
            weekChange: "1.25",
            registeredDecks: [
              {
                deckId,
                title: "Registered Deck",
                value: "6.50",
                binders: [{ collectionId: binderId, displayName: "Alpha Binder", quantity: 1 }],
              },
            ],
          }),
        }),
  );
  await openOverview(page);

  const box = page.getByRole("region", { name: "Overview", exact: true });
  await expect(box).toContainText("$90.10");
  await expect(box).toContainText("5 cards in 2 binders");
  await expect(box.getByRole("link")).toHaveCount(2);
  // The almost worthless binder still has a visible segment.
  const segments = box.locator(".collection-overview-panel__bar a");
  expect((await segments.nth(1).boundingBox())!.width).toBeGreaterThanOrEqual(2.9);

  const breakdown = box.getByRole("button", { name: "Breakdown", exact: true });
  await breakdown.click();
  await expect(box.getByRole("alert")).toContainText("The breakdown could not be loaded.");
  await expectAxeClean(page);
  breakdownFails = false;
  await box.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(box).toContainText("+$1.25 this week");
  await expect(box.getByRole("region", { name: "Type", exact: true })).toContainText("Creatures4");
  await box.getByRole("button", { name: "By value", exact: true }).click();
  await expect(box.getByRole("region", { name: "Type", exact: true })).toContainText("Creatures$90.00");
  const valueTrend = box.locator(".collection-value-trend");
  await expect(valueTrend).toBeVisible();
  await expect(valueTrend).toContainText("Up $5.10 (6%) since");
  await expect(valueTrend).toContainText("Your cards today at each day's price.");
  expect(valueTrendParams?.has("collectionId")).toBe(false);
  const trendBox = (await valueTrend.boundingBox())!;
  const colorBox = (await box.getByRole("region", { name: "Color", exact: true }).boundingBox())!;
  expect(trendBox.y + trendBox.height).toBeLessThanOrEqual(colorBox.y + 1);
  await expectAxeClean(page);

  await page.reload();
  await expect(box.getByRole("button", { name: "Breakdown", exact: true })).toHaveAttribute("aria-expanded", "true");
  await expect(box.getByRole("region", { name: "Type", exact: true })).toContainText("Creatures$90.00");
  await expect(box.getByRole("link", { name: "Registered Deck", exact: true })).toHaveAttribute(
    "href",
    new RegExp(deckId, "u"),
  );
  // Keyboard: each binder is one stop, straight before Breakdown.
  await box.getByRole("button", { name: "Breakdown", exact: true }).focus();
  await page.keyboard.press("Shift+Tab");
  await expect(box.getByRole("link", { name: "Bravo Binder $0.10", exact: true })).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(box.getByRole("link", { name: "Alpha Binder $90.00", exact: true })).toBeFocused();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(new RegExp(bravoId, "u"));
});
