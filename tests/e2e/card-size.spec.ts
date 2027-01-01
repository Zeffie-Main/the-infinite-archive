import { expect, type Locator, type Page, test } from "@playwright/test";
import { seedDeck } from "./build-seed.js";

const slider = (surface: Locator) => surface.getByRole("slider", { name: "Card size", exact: true });
const minimumWidth = (page: Page) =>
  page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--card-size"));
const columnWidths = (grid: Locator) =>
  grid.evaluate((element) => getComputedStyle(element).gridTemplateColumns.split(" ").map(Number.parseFloat));

async function mockCards(page: Page, total: number) {
  const fixture = await (await page.request.get("/api/cards/directory?limit=1")).json();
  const cards = Array.from({ length: total }, (_, index) => ({
    ...fixture.cards[0],
    oracleId: `40000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
    printingId: `41000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
    canonicalName: `Size fixture ${String(index).padStart(3, "0")}`,
  }));
  await page.route("**/api/images/**", (route) =>
    route.fulfill({
      contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="488" height="680"><rect width="488" height="680" fill="#244236"/></svg>',
    }),
  );
  await page.route("**/api/cards/directory?**", (route) => {
    const params = new URL(route.request().url()).searchParams;
    const offset = Number(params.get("offset") ?? 0);
    const limit = Number(params.get("limit") ?? 60);
    return route.fulfill({
      json: { ...fixture, offset, limit, totalCards: total, cards: cards.slice(offset, offset + limit) },
    });
  });
  await page.route(/\/api\/collection\?/, (route) =>
    route.fulfill({
      json: {
        sourceNamespace: "primary-collection",
        activeSnapshotId: "80000000-0000-4000-8000-000000000001",
        previousSnapshotId: null,
        sourceKind: "manual",
        totalLots: 12,
        totalQuantity: 24,
        matchingLots: 12,
        matchingQuantity: 24,
        offset: 0,
        limit: 60,
        currentValue: { state: "unknown", reason: "no-known-prices", pricedLots: 0, pricedQuantity: 0 },
        items: cards.slice(0, 12).map((card, index) => ({
          ...card,
          lotId: `44000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
          cardName: card.canonicalName,
          quantity: 2,
          condition: "near_mint",
          finish: "nonfoil",
          sourceKind: "manual",
          sourceNamespace: "primary-collection",
          comparisonPrice: { state: "missing" },
        })),
      },
    }),
  );
}

test("the last row is full at the smallest and largest card size without scrolling", async ({ page }) => {
  await page.setViewportSize({ width: 1920, height: 1080 });
  await mockCards(page, 300);
  await page.goto("/#cards");
  const cards = page.locator(".cards-screen");
  const size = slider(cards);
  const tiles = cards.locator(".browse-tile");
  await expect(size).toHaveAttribute("aria-valuetext", "3 of 5");
  await size.focus();
  for (const [key, minimum, position] of [
    ["End", 340, "5 of 5"],
    ["Home", 140, "1 of 5"],
  ] as const) {
    await page.keyboard.press(key);
    await expect(size).toHaveAttribute("aria-valuetext", position);
    await expect(size).toBeFocused();
    const widths = await columnWidths(cards.locator(".browse-grid"));
    expect(Math.min(...widths)).toBeGreaterThanOrEqual(minimum);
    expect(Math.max(...widths)).toBeLessThan(minimum * 1.5);
    await expect.poll(async () => (await tiles.count()) % widths.length).toBe(0);
    // The rows reach past the window, so nothing is left to load by hand.
    await expect.poll(async () => (await tiles.last().boundingBox())!.y).toBeGreaterThan(1080);
  }
  await expect(tiles.first().locator("img")).toHaveAttribute("src", /\/normal$/);
});

test("the size chosen in Cards also applies to a binder and a deck after a reload", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1920, height: 1080 });
  const { deckId } = await seedDeck(page, `Card size ${testInfo.project.name}`, 12, true);
  await mockCards(page, 300);
  await page.goto("/#cards");
  const cards = page.locator(".cards-screen");
  await slider(cards).focus();
  await page.keyboard.press("ArrowRight");
  await expect.poll(() => minimumWidth(page)).toBe("260px");
  const cardWidths = await columnWidths(cards.locator(".browse-grid"));

  await page.goto("/#collection");
  await page.reload();
  await page.getByRole("link", { name: "Main collection", exact: true }).click();
  const binder = page.locator(".collection-page:not(.collection-overview):visible");
  await expect(slider(binder)).toHaveAttribute("aria-valuetext", "4 of 5");
  expect(await columnWidths(binder.locator(".browse-grid"))).toEqual(cardWidths);

  await page.goto(`/#decks/${deckId}`);
  const deck = page.locator(".deck-content");
  await page.getByRole("button", { name: "Columns", exact: true }).click();
  await expect(page.getByRole("slider", { name: "Card size", exact: true })).toHaveAttribute(
    "aria-valuetext",
    "4 of 5",
  );
  const widths = await columnWidths(deck.locator(".deck-board ul").first());
  expect(Math.min(...widths)).toBeGreaterThanOrEqual(260);
  expect(Math.max(...widths)).toBeLessThan(390);
  await page.getByRole("button", { name: "List", exact: true }).click();
  await expect(page.getByRole("slider", { name: "Card size", exact: true })).toHaveCount(0);
});
