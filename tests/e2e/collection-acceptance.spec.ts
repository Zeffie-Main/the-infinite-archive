import { expect, test } from "@playwright/test";
import {
  continueCollectionImport,
  expectCollectionImportSucceeded,
  importCsvTrigger,
  resetMainCollection,
  revealCollectionImport,
} from "./collection-import-helpers.js";

test("Collection acceptance imports from the overview panel and auto-loads binder lots in full rows @mobile", async ({
  page,
}, testInfo) => {
  test.setTimeout(60000);
  await resetMainCollection(page);
  const csv = [
    "Name,Scryfall ID,Quantity,Finish",
    ...Array.from({ length: 320 }, () => "Fixture Dawn // Fixture Dusk,20000000-0000-4000-8000-000000000001,1,nonfoil"),
  ].join("\n");
  let applyRequests = 0;
  page.on("request", (request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname === "/api/collection/import/apply")
      applyRequests += 1;
  });

  await page.goto("/#collection");
  await expect(importCsvTrigger(page)).toHaveAttribute("aria-expanded", "false");
  const panel = await revealCollectionImport(page);
  await expect(panel.getByRole("heading", { name: "Import into the Main collection", exact: true })).toBeVisible();
  await panel.getByLabel("From file").setInputFiles({
    name: "collection.csv",
    mimeType: "text/csv",
    buffer: Buffer.from(csv),
  });
  // File selection reads local text only; no preview and no inventory write.
  await expect.poll(() => applyRequests).toBe(0);
  await continueCollectionImport(page);
  await expect(panel.getByRole("button", { name: "Import", exact: true })).toBeEnabled();
  const applyResponse = () =>
    page.waitForResponse(
      (response) =>
        response.request().method() === "POST" && new URL(response.url()).pathname === "/api/collection/import/apply",
    );
  const importButton = panel.getByRole("button", { name: "Import", exact: true });
  let firstApplyResponse = applyResponse();
  await importButton.click();
  let firstApply = await firstApplyResponse;
  // Both Playwright projects share the isolated singleton. A genuine concurrent
  // head change is expected; the panel retains the draft and requires a fresh
  // explicit Import instead of retrying the stale review.
  if (firstApply.status() === 409) {
    firstApplyResponse = applyResponse();
    await importButton.click();
    firstApply = await firstApplyResponse;
  }
  expect(firstApply.status()).toBe(200);
  expect((await firstApply.json()).state).toBe("applied");
  // The legacy Main import closes through the same overview success UX: panel
  // hidden, focus back on the disclosure and the outcome visible outside it.
  await expectCollectionImportSucceeded(page, /320 copies from 320 rows are (now|already) active/);
  await page.screenshot({ path: `.local/collection-overview-import-${testInfo.project.name}.png`, fullPage: false });

  await page.getByRole("link", { name: "Main collection", exact: true }).click();
  const surface = page.locator(".collection-page:not(.collection-overview):visible");
  const cards = surface.locator(".collection-card");
  await expect(cards.first()).toBeVisible();
  // Import belongs to the overview, never to the opened collection detail.
  await expect(surface.locator('input[type="file"], .collection-import-panel')).toHaveCount(0);
  await expect(surface.locator(".collection-metrics--current")).toHaveCount(0);
  const columns = await surface
    .locator(".collection-list")
    .evaluate((element) => getComputedStyle(element).gridTemplateColumns.split(/\s+/).filter(Boolean).length);
  const firstWhole = Math.floor(60 / columns) * columns;
  const firstRendered = firstWhole > 0 ? firstWhole : 60;
  await expect(cards).toHaveCount(firstRendered);
  expect(firstRendered % columns).toBe(0);
  if (testInfo.project.name === "chromium-desktop") {
    const originalViewport = page.viewportSize()!;
    for (const width of [1000, 654]) {
      await page.setViewportSize({ width, height: 844 });
      const dimensions = await page.evaluate(() => ({
        width: document.documentElement.clientWidth,
        scrollWidth: document.documentElement.scrollWidth,
      }));
      expect(dimensions.scrollWidth).toBeLessThanOrEqual(dimensions.width);
    }
    await page.setViewportSize(originalViewport);
  }
  while ((await cards.count()) < 320) {
    const count = await cards.count();
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    await expect.poll(async () => cards.count(), { timeout: 15000 }).toBeGreaterThan(count);
  }
  await expect(cards).toHaveCount(320);
  await page.evaluate(() => window.scrollTo(0, 0));
  await surface.getByLabel("Card name", { exact: true }).fill("definitely-no-fixture-match");
  await expect(page.locator(".collection-card")).toHaveCount(0);
  await surface.getByLabel("Card name", { exact: true }).fill("");
  await expect.poll(async () => cards.count()).toBeGreaterThanOrEqual(firstRendered);
  expect((await cards.count()) % columns).toBe(0);
  await surface.getByRole("combobox", { name: /Sort by/ }).selectOption("quantity");
  const direction = surface.locator(".directory-direction");
  await expect(direction).toHaveAttribute("aria-label", "Sort descending");
  await direction.click();
  await expect(direction).toHaveAttribute("aria-label", "Sort ascending");
  await direction.click();
  await expect(direction).toHaveAttribute("aria-label", "Sort descending");
  await expect(page.getByText("Searching…", { exact: true })).toBeHidden();

  // Reapplying the identical file adds the whole file again, like ManaBox.
  await surface.getByRole("button", { name: /Back to collections/ }).click();
  await revealCollectionImport(page);
  await panel.getByLabel("From file").setInputFiles({
    name: "collection.csv",
    mimeType: "text/csv",
    buffer: Buffer.from(csv),
  });
  await continueCollectionImport(page);
  const repeatedApplyResponse = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" && new URL(response.url()).pathname === "/api/collection/import/apply",
  );
  await panel.getByRole("button", { name: "Import", exact: true }).click();
  const repeatedApply = await repeatedApplyResponse;
  expect(repeatedApply.status()).toBe(200);
  expect((await repeatedApply.json()).state).toBe("applied");
  await expectCollectionImportSucceeded(page, "320 copies from 320 rows are now active in the Main collection.");
  expect((await (await page.request.get("/api/collection?offset=0&limit=1")).json()).totalQuantity).toBe(640);
});
