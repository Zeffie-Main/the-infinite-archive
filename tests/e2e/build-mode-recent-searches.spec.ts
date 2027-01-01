import { randomUUID } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { openSearchOptions, searchOptionsToggle } from "./build-search-helpers.js";
import { saveBuildDraft } from "./deck-actions-helpers.js";

const historyKey = "mtg-tool.build-search-history.v1";

async function seedDeck(page: Page, title: string) {
  const health = await (await page.request.get("/api/health")).json();
  const headers = { Origin: "http://127.0.0.1:4311", "x-mtg-tool-write-token": health.writeToken };
  const created = await page.request.post("/api/decks", { headers, data: { title } });
  expect(created.ok(), await created.text()).toBe(true);
  const { document } = await created.json();
  return document.deckId as string;
}

async function openBuildSearch(page: Page) {
  const deckId = await seedDeck(page, `Recent searches ${randomUUID()}`);
  await page.goto(`/#decks/${deckId}`);
  await page.getByRole("button", { name: "Build mode", exact: true }).click();
  const search = page.getByPlaceholder("Add cards", { exact: true });
  await expect(search).toBeVisible();
  // Click the text area, not the centre: the Collection toggle and options glyph own the field's right end.
  await search.click({ position: { x: 24, y: 12 } });
  return { deckId, search };
}

const historyToggle = (page: Page) => page.getByRole("button", { name: "Recent searches" });
const historyEntries = (page: Page) => page.getByRole("list", { name: "Recent searches" }).getByRole("button");
const historyEntry = (page: Page, query: string) => historyEntries(page).filter({ hasText: query });
const clearQuery = (page: Page) => page.getByRole("button", { name: "Clear card search" });
const clearHistory = (page: Page) => page.getByRole("button", { name: "Clear", exact: true });

test("build-mode recent searches record, restore filters, persist and clear @mobile", async ({ page }) => {
  const { search } = await openBuildSearch(page);
  await page.setViewportSize({ width: 390, height: 844 });

  await expect(historyToggle(page)).toHaveAttribute("aria-expanded", "true");
  await expect(page.getByText("No recent searches.")).toBeVisible();

  // The list floats over the bar, so its first outside click dismisses it.
  await page.getByText("No recent searches.").click();
  await expect(page.locator(".build-search-history")).toHaveCount(0);

  // The ranking filters travel with the recorded query.
  await openSearchOptions(page);
  const rankingPanel = page.locator(".build-search-ranking");
  await rankingPanel.locator("select").nth(0).selectOption("owned-budget");
  await rankingPanel.locator("select").nth(1).selectOption("none");
  await rankingPanel.locator("input").fill("5");

  const recorded = page.waitForResponse(
    (response) =>
      response.url().includes("/construction-search") && response.url().includes("budget=5") && response.ok(),
  );
  await search.fill("Missing fixture card");
  await page.keyboard.press("Enter");
  await recorded;

  // Enter records once, and the empty focused field shows it.
  await clearQuery(page).click();
  await expect(historyEntry(page, "Missing fixture card")).toContainText("Owned first · No ownership · ≤ $5");
  await expect(historyEntries(page)).toHaveCount(1);

  // Reset the ranking so a restored entry has filters to bring back.
  await openSearchOptions(page);
  await rankingPanel.locator("select").nth(0).selectOption("name");
  await rankingPanel.locator("select").nth(1).selectOption("");
  await rankingPanel.locator("input").fill("");
  await search.click({ position: { x: 24, y: 12 } });

  await page.reload();
  await page.getByRole("button", { name: "Build mode", exact: true }).click();
  await search.click({ position: { x: 24, y: 12 } });
  await expect(historyEntry(page, "Missing fixture card")).toBeVisible();
  expect(await page.evaluate((key) => localStorage.getItem(key), historyKey)).not.toBeNull();

  const restored = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return (
      url.pathname.includes("/construction-search") &&
      url.searchParams.get("q") === "Missing fixture card" &&
      url.searchParams.get("sort") === "owned-budget" &&
      url.searchParams.get("pool") === "none" &&
      url.searchParams.get("budget") === "5"
    );
  });
  await historyEntry(page, "Missing fixture card").click();
  await restored;
  await expect(search).toHaveValue("Missing fixture card");
  await expect(search).toBeFocused();
  const restoredRanking = page.locator(".build-search-ranking");
  await expect(restoredRanking.locator("select").nth(0)).toHaveValue("owned-budget");
  await expect(restoredRanking.locator("select").nth(1)).toHaveValue("none");
  await expect(restoredRanking.locator("input")).toHaveValue("5");

  // Re-recording the same query and filters moves it to the top without a duplicate.
  await page.keyboard.press("Enter");
  await clearQuery(page).click();
  await expect(historyEntries(page)).toHaveCount(1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);

  await clearHistory(page).click();
  await expect(page.getByText("No recent searches.")).toBeVisible();
  await expect(search).toBeFocused();
  expect(await page.evaluate((key) => localStorage.getItem(key), historyKey)).toBeNull();
});

test("build-mode recent searches stay keyboard reachable and record an activated result @mobile", async ({ page }) => {
  const { search } = await openBuildSearch(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route("**/api/collection/named/candidates", (route) =>
    route.fulfill({ json: { candidates: [], truncated: false } }),
  );

  // Activating a result is the second way a search is recorded.
  await search.fill("Fixture Art 02");
  const card = page
    .getByRole("group", { name: "Card search results" })
    .getByRole("button")
    .filter({ hasText: "Fixture Art 02" });
  // The add is a draft until Save; wait for the save so only the restore is observed below.
  const added = page.waitForResponse((r) => r.request().method() === "POST" && /\/versions$/.test(r.url()));
  await card.click();
  await saveBuildDraft(page);
  await added;
  await expect(search).toHaveValue("");
  await search.focus(); // clicking Save moved focus away, which closes the history list
  await expect(historyEntry(page, "Fixture Art 02")).toBeVisible();

  // The disclosure, an entry and Clear are all Tab/Enter reachable.
  await search.focus();
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: "Search only cards in my collection" })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(searchOptionsToggle(page)).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(historyToggle(page)).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(historyToggle(page)).toHaveAttribute("aria-expanded", "false");
  await page.keyboard.press("Enter");
  await expect(historyToggle(page)).toHaveAttribute("aria-expanded", "true");

  await page.keyboard.press("Tab");
  await expect(clearHistory(page)).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(historyEntry(page, "Fixture Art 02")).toBeFocused();

  // Restoring from the keyboard runs the search but sends no history anywhere.
  const requests: string[] = [];
  page.on("request", (request) => requests.push(`${request.method()} ${new URL(request.url()).pathname}`));
  const restored = page.waitForResponse(
    (response) =>
      new URL(response.url()).searchParams.get("q") === "Fixture Art 02" && response.url().includes("/search"),
  );
  await page.keyboard.press("Enter");
  await restored;
  await expect(search).toHaveValue("Fixture Art 02");
  await expect(search).toBeFocused();
  expect(requests.filter((request) => /history|recent/i.test(request))).toEqual([]);
  expect(requests.filter((request) => !request.startsWith("GET "))).toEqual([]);

  await expect(page.locator(".build-search-history")).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);

  await clearQuery(page).click();
  await search.focus(); // clicking Save moved focus away, which closes the history list
  await expect(historyEntry(page, "Fixture Art 02")).toBeVisible();
  expect(
    await page.locator(".build-search-history").evaluate((element) => element.scrollWidth - element.clientWidth),
  ).toBeLessThanOrEqual(1);
  expect((await new AxeBuilder({ page }).include(".deck-construction-controls").analyze()).violations).toEqual([]);
  await clearHistory(page).focus();
  await page.keyboard.press("Enter");
  await expect(page.getByText("No recent searches.")).toBeVisible();
});
