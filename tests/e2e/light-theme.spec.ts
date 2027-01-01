import { randomUUID } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { seedDeck } from "./build-seed.js";
import { closeMaintenance, openMaintenanceTool } from "./maintenance-helpers.js";

test.use({ reducedMotion: "reduce" });

const themeKey = "mtg-tool.theme.v1";
const accentKey = "mtg-tool.accent.v1";
const printingId = "30000000-0000-4000-8000-000000000001";
const oracleId = "40000000-0000-4000-8000-000000000001";

async function writeHeaders(page: Page) {
  const health = await (await page.request.get("/api/health")).json();
  const origin = new URL(test.info().project.use.baseURL ?? "http://127.0.0.1:4312").origin;
  return { Origin: origin, "x-mtg-tool-write-token": health.writeToken as string };
}

async function seedMainCollection(page: Page) {
  const headers = await writeHeaders(page);
  const reset = await page.request.post("/test-control/reset-main-collection", { headers, data: {} });
  expect(reset.ok(), await reset.text()).toBe(true);
  const csv = "Quantity,Scryfall ID,Finish,Language\n1,20000000-0000-4000-8000-000000000002,normal,en\n";
  const format = "auto";
  const preview = await page.request.post("/api/collection/import/preview", {
    headers,
    data: { csv, format },
  });
  expect(preview.ok(), await preview.text()).toBe(true);
  const review = await preview.json();
  const applied = await page.request.post("/api/collection/import/apply", {
    headers,
    data: {
      csv,
      format,
      contentSha256: review.contentSha256,
      expectedActiveSnapshotId: review.expectedActiveSnapshotId,
      ...(review.expectedCatalogReview ? { expectedCatalogReview: review.expectedCatalogReview } : {}),
      acknowledgeWarnings: true,
    },
  });
  expect(applied.ok(), await applied.text()).toBe(true);
}

async function seedWishlist(page: Page, name: string) {
  const headers = await writeHeaders(page);
  const created = await page.request.post("/api/wishlists", { headers, data: { name } });
  expect(created.ok(), await created.text()).toBe(true);
  const document = await created.json();
  const added = await page.request.post(`/api/wishlists/${document.wishlistId}/items`, {
    headers,
    data: {
      expectedRevision: document.revision,
      ...(document.catalogReview ? { expectedCatalogReview: document.catalogReview } : {}),
      oracleId,
      quantity: 1,
      printingId,
      finish: "nonfoil",
    },
  });
  expect(added.ok(), await added.text()).toBe(true);
  return document.wishlistId as string;
}

async function expectContrastClean(page: Page, include?: string) {
  let builder = new AxeBuilder({ page }).withRules(["color-contrast"]);
  if (include) builder = builder.include(include);
  const results = await builder.analyze();
  expect(
    results.violations,
    results.violations
      .map(
        (violation) =>
          `${violation.id}: ${violation.nodes
            .map((node) => `${node.target.join(" ")} — ${node.failureSummary ?? node.html}`)
            .join("\n")}`,
      )
      .join("\n"),
  ).toEqual([]);
}

const themeRow = (page: Page) =>
  page.locator("#settings-overlay .settings-row").filter({ has: page.locator("#theme-heading") });

test("choosing Light in Settings keeps the app light after a reload", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "dark" });
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto("/#decks");
  await expect(page.locator("html")).not.toHaveAttribute("data-theme");
  await openMaintenanceTool(page, "Appearance");
  const row = themeRow(page);
  await expect(row.getByRole("heading", { name: "Theme", exact: true })).toBeVisible();
  await expect(row).toContainText("System follows the light or dark setting of your computer.");
  await row.getByRole("radio", { name: "Light", exact: true }).check();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  expect(await page.evaluate((key) => window.localStorage.getItem(key), themeKey)).toBe("light");
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await openMaintenanceTool(page, "Appearance");
  await expect(themeRow(page).getByRole("radio", { name: "Light", exact: true })).toBeChecked();
});

test("System follows the computer's light or dark setting without a reload", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "dark" });
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto("/#decks");
  await openMaintenanceTool(page, "Appearance");
  await themeRow(page).getByRole("radio", { name: "System", exact: true }).check();
  expect(await page.evaluate((key) => window.localStorage.getItem(key), themeKey)).toBe("system");
  await expect(page.locator("html")).not.toHaveAttribute("data-theme");
  await page.emulateMedia({ colorScheme: "light" });
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await page.emulateMedia({ colorScheme: "dark" });
  await expect(page.locator("html")).not.toHaveAttribute("data-theme");
});

test("Light theme with gold passes color contrast on every main screen", async ({ page }) => {
  test.setTimeout(120000);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.addInitScript((key) => window.localStorage.setItem(key, "light"), themeKey);
  const { deckId } = await seedDeck(page, `Light theme gold ${randomUUID().slice(0, 8)}`, 2);
  await seedMainCollection(page);
  const wishlistId = await seedWishlist(page, `Light wishlist ${randomUUID().slice(0, 8)}`);

  await page.goto("/");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await expect(page.locator(".home-screen")).toBeVisible();
  await expect(page.locator(".home-screen").getByRole("heading", { name: "Decks", exact: true })).toBeVisible();
  await expectContrastClean(page);

  await page.goto("/#cards");
  await page.locator("#catalog-search").fill("Fixture Art");
  await page.locator("#catalog-search").press("Enter");
  await expect(page.locator(".browse-tile").first()).toBeVisible();
  await expectContrastClean(page);

  await page.getByRole("button", { name: "Open Fixture Art 01 card details" }).first().click();
  await expect(page.locator("dialog.card-view")).toBeVisible();
  await expectContrastClean(page);

  await page.keyboard.press("Escape");
  await page.goto("/#collection");
  await expect(page.locator(".collection-overview").getByRole("link", { name: /Main collection/ })).toBeVisible();
  await expectContrastClean(page);

  await page.goto("/#collection/main");
  await expect(page.locator(".collection-card").first()).toBeVisible();
  await expectContrastClean(page);

  await page.goto("/#decks");
  await expect(page.locator(".deck-library .deck-tile").first()).toBeVisible();
  await expectContrastClean(page);

  await page.goto(`/#decks/${deckId}`);
  await expect(page.locator(".deck-content .deck-entry-row").first()).toBeVisible();
  await expectContrastClean(page);

  await page.goto("/#wishlist");
  await expect(page.locator(".wishlist-screen .deck-tile").first()).toBeVisible();
  await expectContrastClean(page);

  await page.goto("/");
  await openMaintenanceTool(page, "Appearance");
  await expect(page.locator("#settings-overlay [data-settings-panel='display']")).toBeVisible();
  await expectContrastClean(page, "#settings-overlay");
  await closeMaintenance(page);

  await page.getByRole("button", { name: "Open chat", exact: true }).click();
  const chat = page.getByRole("dialog", { name: "Chat", exact: true });
  await chat
    .getByPlaceholder("Ask about your cards, or say what to change", { exact: true })
    .fill("Find Fixture Art 01");
  await chat.getByPlaceholder("Ask about your cards, or say what to change", { exact: true }).press("Enter");
  await expect(chat.getByRole("button", { name: "Fixture Art 01", exact: true })).toBeVisible();
  await expectContrastClean(page, ".chat-panel");

  await page.goto(`/#wishlist/${wishlistId}`);
  await expect(page.locator(".wishlist-page .deck-entry-row").first()).toBeVisible();
  await expectContrastClean(page);
});

for (const guild of ["boros", "simic"] as const) {
  test(`Light theme with ${guild} passes color contrast on Decks and an open deck`, async ({ page }) => {
    test.setTimeout(60000);
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.addInitScript(
      ({ theme, accent, value }) => {
        window.localStorage.setItem(theme, "light");
        window.localStorage.setItem(accent, value);
      },
      { theme: themeKey, accent: accentKey, value: guild },
    );
    const { deckId } = await seedDeck(page, `Light ${guild} ${randomUUID().slice(0, 8)}`, 2);
    await page.goto("/#decks");
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
    await expect(page.locator("html")).toHaveAttribute("data-guild", guild);
    await expect(page.locator(".deck-library .deck-tile").first()).toBeVisible();
    await expectContrastClean(page);
    await page.goto(`/#decks/${deckId}`);
    await expect(page.locator(".deck-content .deck-entry-row").first()).toBeVisible();
    await expectContrastClean(page);
  });
}
