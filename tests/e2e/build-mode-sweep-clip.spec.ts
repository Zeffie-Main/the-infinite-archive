import { expect, type Page, test } from "@playwright/test";
import { seedDeck } from "./build-seed.js";

async function openStacks(page: Page, title: string) {
  const { deckId } = await seedDeck(page, title, 30, true);
  await page.goto(`/#decks/${deckId}`);
  await page.getByRole("button", { name: "Build mode", exact: true }).click();
  await page.getByRole("combobox", { name: "View", exact: true }).selectOption("stacks");
  return page.getByRole("region", { name: "Mainboard", exact: true });
}

const pageMetrics = (page: Page) =>
  page.evaluate(() => ({
    scrollHeight: document.documentElement.scrollHeight,
    statsTop: document.querySelector("#build-stats-section")!.getBoundingClientRect().top + window.scrollY,
  }));

test("the Cards area clips the hover sweep at its bottom edge without moving the page @mobile", async ({
  page,
}, testInfo) => {
  const mobile = testInfo.project.name === "chromium-mobile";
  await page.setViewportSize(mobile ? { width: 390, height: 844 } : { width: 1280, height: 800 });
  const mainboard = await openStacks(page, `Sweep clip ${testInfo.project.name}`);
  const area = page.locator(".build-slot--canvas");
  await expect(area).toHaveCSS("overflow-y", "clip");
  // Only the bottom edge clips; the sides stay open for the fixed-position menus and hover chrome.
  await expect(area).toHaveCSS("overflow-x", "visible");

  // The sticky Cards | Stats row still sticks while the page scrolls through the area.
  await page.evaluate(() => window.scrollTo({ top: document.documentElement.scrollHeight / 2, behavior: "instant" }));
  const tabs = (await page.getByRole("tablist", { name: "Build sections" }).boundingBox())!;
  expect(tabs.y).toBeGreaterThanOrEqual(0);
  expect(tabs.y).toBeLessThan(150);

  if (mobile) return; // the sweep is a hover behaviour; touch has none
  // The lowest card ends the stacks; hovering the card before it slides it down past the area's bottom edge.
  const cards = mainboard.locator(".card-stack-card");
  const bottoms = await Promise.all(
    (await cards.all()).map(async (card) => {
      const box = (await card.boundingBox())!;
      return box.y + box.height;
    }),
  );
  const lowest = bottoms.indexOf(Math.max(...bottoms));
  const last = cards.nth(lowest);
  // Bring the area's bottom edge into the viewport so the hit tests below can reach it.
  await area.evaluate((el) =>
    window.scrollTo({
      top: el.getBoundingClientRect().bottom + window.scrollY - innerHeight + 150,
      behavior: "instant",
    }),
  );
  const before = await pageMetrics(page);
  await cards.nth(lowest - 1).hover();
  const lastAtRest = (await last.boundingBox())!;
  await expect.poll(async () => (await last.boundingBox())!.y, { timeout: 3000 }).toBeGreaterThan(lastAtRest.y + 50);
  const areaBox = (await area.boundingBox())!;
  const areaBottom = areaBox.y + areaBox.height;
  const slid = (await last.boundingBox())!;
  expect(slid.y).toBeLessThan(areaBottom - 10);
  expect(slid.y + slid.height).toBeGreaterThan(areaBottom + 10);
  expect(await pageMetrics(page)).toEqual(before);
  // The slid card overhangs the area into the Stats section: it is still hit just above the edge and not at all just below it.
  const hit = (offset: number) =>
    last.evaluate((node, y) => {
      const box = node.getBoundingClientRect();
      const found = document.elementFromPoint(box.x + box.width / 2, y);
      return !!found && node.contains(found);
    }, areaBottom + offset);
  expect(await hit(-5)).toBe(true);
  expect(await hit(5)).toBe(false);
});
