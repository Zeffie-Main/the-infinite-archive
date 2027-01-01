import { expect, type Locator, test } from "@playwright/test";
import { openDeckRows } from "./deck-actions-helpers.js";
import { seedDeck } from "./build-seed.js";

async function expectNoOverlap(controls: Locator) {
  const boxes = await controls.evaluateAll((elements) =>
    elements.filter((element) => element.checkVisibility()).map((element) => element.getBoundingClientRect().toJSON()),
  );
  expect(boxes.length).toBeGreaterThan(1);
  for (const [index, box] of boxes.entries()) {
    for (const other of boxes.slice(index + 1)) {
      const width = Math.min(box.right, other.right) - Math.max(box.left, other.left);
      const height = Math.min(box.bottom, other.bottom) - Math.max(box.top, other.top);
      expect(Math.min(width, height)).toBeLessThanOrEqual(0.5);
    }
  }
}

test("1000px keeps the desktop deck layout scaled and usable", async ({ page }, testInfo) => {
  const { deckId } = await seedDeck(page, `Viewport scaling ${testInfo.project.name}`, 10);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`/#decks/${deckId}`);
  await openDeckRows(page);
  const shell = page.locator("#root");
  const brand = page.locator(".brand > span:last-child");
  const toolbar = page.locator(".deck-list-toolbar");
  const firstRow = page.locator(".deck-entry-row").first();
  await expect(firstRow).toBeVisible();
  const desktop = (await toolbar.boundingBox())!;

  await page.setViewportSize({ width: 1000, height: 900 });
  await expect(shell).toHaveCSS("zoom", "0.78125");
  await expect(brand).toBeVisible();
  const scaled = (await toolbar.boundingBox())!;
  expect(Math.abs(scaled.width - desktop.width * (1000 / 1280))).toBeLessThanOrEqual(3);
  expect(Math.abs(scaled.height - desktop.height * (1000 / 1280))).toBeLessThanOrEqual(1);
  await expectNoOverlap(page.getByRole("navigation", { name: "Primary navigation" }).locator("a, button"));
  await expectNoOverlap(toolbar.locator("button, select"));
  await expectNoOverlap(
    firstRow.locator(
      ".deck-entry-name, .deck-entry-live-quantity, button:not(.deck-entry-name button, .deck-entry-live-quantity button, .deck-entry-name)",
    ),
  );
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(
    true,
  );

  const organize = page.getByRole("button", { name: "Sort, filter, and group cards" });
  await organize.click();
  const panel = page.locator("#deck-factual-controls");
  await expect(panel).toBeInViewport();
  const anchorBounds = (await organize.boundingBox())!;
  const panelBounds = (await panel.boundingBox())!;
  expect(panelBounds.y).toBeGreaterThanOrEqual(anchorBounds.y + anchorBounds.height);
  expect(Math.abs(panelBounds.x + panelBounds.width - anchorBounds.x - anchorBounds.width)).toBeLessThanOrEqual(1);
  await page.keyboard.press("Escape");
  await expect(organize).toBeFocused();
});

test("1440px and 390px both use their native layouts @mobile", async ({ page }) => {
  await page.goto("/#decks");
  const shell = page.locator("#root");
  const brand = page.locator(".brand > span:last-child");
  for (const [width, brandVisible] of [
    [1440, true],
    [390, false],
  ] as const) {
    await page.setViewportSize({ width, height: 900 });
    await expect(shell).toHaveCSS("zoom", "1");
    if (brandVisible) await expect(brand).toBeVisible();
    else await expect(brand).toBeHidden();
  }
});
