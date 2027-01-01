import { randomUUID } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import { closeSearchOptions, openSearchOptions } from "./build-search-helpers.js";
import { saveBuildDraft } from "./deck-actions-helpers.js";

test("build-mode add cards ranks by owned and budget and adds by keyboard @mobile", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const health = await (await page.request.get("/api/health")).json();
  const created = await page.request.post("/api/decks", {
    headers: { Origin: "http://127.0.0.1:4311", "x-mtg-tool-write-token": health.writeToken },
    data: { title: `Builder add cards ${randomUUID()}` },
  });
  expect(created.ok(), await created.text()).toBe(true);
  const { document } = await created.json();
  const deckPath = `/api/decks/${document.deckId}`;

  await page.goto(`/#decks/${document.deckId}`);
  await page.getByRole("button", { name: "Build mode", exact: true }).click();
  const search = page.getByPlaceholder("Add cards", { exact: true });
  await expect(search).toBeVisible();
  await openSearchOptions(page);
  const rankingPanel = page.locator(".build-search-ranking");
  // The three ranking fields are always visible in the options panel.
  await expect(rankingPanel).toBeVisible();
  await expect(rankingPanel.locator("select").nth(0)).toHaveValue("name");
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);

  const ranked = page.waitForResponse(
    (response) => response.url().includes(`${deckPath}/construction-search`) && response.url().includes("pool=none"),
  );
  await rankingPanel.locator("select").nth(0).selectOption("owned-budget");
  await rankingPanel.locator("select").nth(1).selectOption("none");
  await rankingPanel.locator("input").fill("5");
  await expect(rankingPanel.locator("select").nth(0)).toHaveValue("owned-budget");
  await expect(rankingPanel.locator("select").nth(1)).toHaveValue("none");
  await expect(rankingPanel.locator("input")).toHaveValue("5");

  // The open panel fits and stays axe-clean at 390 too.
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);

  await search.fill("Fixture Art 0");
  const response = await ranked;
  expect(response.ok(), await response.text()).toBe(true);
  expect(new URL(response.url()).searchParams.get("sort")).toBe("owned-budget");

  const rows = page.getByRole("group", { name: "Card search results" }).getByRole("button");
  await expect(rows.first()).toHaveText("Fixture Art 01");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  await rows.first().focus();
  await page.keyboard.press("ArrowDown");
  await expect(rows.nth(1)).toBeFocused();
  await page.keyboard.press("Enter");
  // The open panel covers the wrapped Save button at 390; close it first.
  await closeSearchOptions(page);
  await saveBuildDraft(page);
  await expect
    .poll(async () => {
      const saved = await page.request.get(deckPath);
      return (await saved.json()).document.version.entries.length;
    })
    .toBe(1);
});
