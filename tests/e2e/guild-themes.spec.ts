import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { openMaintenanceTool } from "./maintenance-helpers.js";

test.use({ reducedMotion: "reduce" });

const guilds = [
  "azorius",
  "dimir",
  "rakdos",
  "gruul",
  "selesnya",
  "orzhov",
  "izzet",
  "golgari",
  "boros",
  "simic",
] as const;

async function expectContrastClean(page: Page, include: string) {
  const results = await new AxeBuilder({ page }).include(include).withRules(["color-contrast"]).analyze();
  expect(results.violations).toEqual([]);
}

for (const guild of guilds) {
  test(`${guild} guild theme keeps the Decks screen and Appearance readable`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.addInitScript((value) => window.localStorage.setItem("mtg-tool.accent.v1", value), guild);
    await page.goto("/#decks");
    await expect(page.locator("html")).toHaveAttribute("data-guild", guild);
    await expect(page.locator("html")).not.toHaveAttribute("data-accent");
    await expect(page.locator(".decks-screen")).toBeVisible();
    await expectContrastClean(page, ".decks-screen");
    await openMaintenanceTool(page, "Appearance");
    await expect(page.locator("#settings-overlay [data-settings-panel='display']")).toBeVisible();
    await expectContrastClean(page, "#settings-overlay");
  });
}
