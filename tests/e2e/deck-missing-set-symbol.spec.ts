import { expect, test } from "@playwright/test";
import { seedDeck } from "./build-seed.js";

// The fixture's `art` set has no provider symbol. The route answers 204, the
// client records the miss, and a later open of the same deck must not ask again.
test("reopening a deck issues no repeat request for a missing set symbol", async ({ page }) => {
  test.setTimeout(120_000);
  const requests: string[] = [];
  await page.route("**/api/set-symbols/**", (route) => {
    requests.push(new URL(route.request().url()).pathname);
    return route.fulfill({ status: 204, headers: { "x-mtg-tool-set-symbol": "missing" } });
  });
  const { deckId } = await seedDeck(page, `Missing set symbol ${Date.now().toString(36)}`);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto("/#decks");
  await expect(page.locator(".deck-library")).toBeVisible();

  const openDeck = async () => {
    await page.evaluate((id) => {
      window.location.hash = `#decks/${id}`;
    }, deckId);
    await expect(page.locator(".deck-content")).toBeVisible();
    const fallback = page.locator(".deck-entry-row .deck-set-icon-fallback").first();
    await expect(fallback).toBeVisible();
    await expect(fallback).toHaveText("ART");
    await expect(fallback).toHaveAttribute("aria-label", "ART set symbol unavailable");
  };
  const closeDeck = async () => {
    await page.evaluate(() => {
      window.location.hash = "#decks";
    });
    await expect(page.locator(".deck-library")).toBeVisible();
  };

  await openDeck();
  await expect.poll(() => requests.length).toBeGreaterThan(0);
  await page.waitForTimeout(500);
  // The first open may race the facts preload and the row loader, so it can ask
  // once or twice before the miss is known; every later open must ask zero times.
  expect(requests.length).toBeGreaterThan(0);

  requests.length = 0;
  for (let round = 0; round < 3; round += 1) {
    await closeDeck();
    await openDeck();
    await page.waitForTimeout(500);
  }
  expect(requests).toEqual([]);
});
