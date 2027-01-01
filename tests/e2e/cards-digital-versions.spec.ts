import { expect, type Locator, type Page, test } from "@playwright/test";

/** Set MTG_LOOK_DIR to also save review pictures of the three places. */
const look = async (page: Page, name: string) => {
  if (process.env.MTG_LOOK_DIR) await page.screenshot({ path: `${process.env.MTG_LOOK_DIR}/${name}.png` });
};
const tile = (page: Page, name: string) =>
  page
    .locator(".card-directory-option")
    .filter({ has: page.getByRole("button", { name: `Open ${name} card details`, exact: true }) });
const tags = (scope: Locator) => scope.locator(".tag").allTextContents();

async function searchLedger(page: Page) {
  await page.goto("/#cards");
  const search = page.locator("#catalog-search");
  await search.fill("Ledger");
  await search.press("Enter");
  await expect(tile(page, "Ledger Golem")).toBeVisible();
}

async function chooseVersion(page: Page, version: string, screenshot?: string) {
  await page.getByRole("button", { name: /^Filters/ }).click();
  const pills = page.getByRole("group", { name: "Card versions" });
  await pills.getByRole("button", { name: version, exact: true }).click();
  await expect(pills.getByRole("button", { name: version, exact: true })).toHaveAttribute("aria-pressed", "true");
  if (screenshot) {
    await pills.scrollIntoViewIfNeeded();
    await look(page, screenshot);
  }
  await page.getByRole("button", { name: "Close filters" }).click();
}

const deckCount = async (page: Page) =>
  ((await (await page.request.get("/api/decks")).json()) as { decks: unknown[] }).decks.length;

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 1920, height: 1080 });
});

test("digital versions: Cards starts on Paper and lists Arena and MTGO cards with labels when asked", async ({
  page,
}) => {
  await searchLedger(page);
  await expect(page.locator(".card-directory-option")).toHaveCount(1);
  expect(await tags(tile(page, "Ledger Golem"))).toEqual([]);

  await chooseVersion(page, "All", "filter-panel");
  await expect(page.locator(".card-directory-option")).toHaveCount(5);
  // The rebalance and its paper original stay two cards.
  expect(await tags(tile(page, "Ledger Golem"))).toEqual([]);
  expect(await tags(tile(page, "A-Ledger Golem"))).toEqual(["Arena", "Rebalanced"]);
  // Two labels neither wrap the count line nor make the tile taller than a paper one.
  const heights = (name: string) =>
    tile(page, name).evaluate((option) => [
      option.getBoundingClientRect().height,
      option.querySelector("small")?.getBoundingClientRect().height,
    ]);
  expect(await heights("A-Ledger Golem")).toEqual(await heights("Ledger Golem"));
  expect(await tags(tile(page, "Ledger Sprite"))).toEqual(["Arena"]);
  expect(await tags(tile(page, "Ledger Relic"))).toEqual(["MTGO"]);
  // A card no source places anywhere is never called Paper.
  expect(await tags(tile(page, "Ledger Unplaced"))).toEqual([]);
  await expect(tile(page, "Ledger Unplaced")).not.toContainText("Paper");
  await look(page, "tiles");

  await chooseVersion(page, "MTGO");
  await expect(page.locator(".card-directory-option")).toHaveCount(1);
  await expect(tile(page, "Ledger Relic")).toBeVisible();
  await page.getByRole("button", { name: /Card versions: MTGO/ }).click();
  await expect(tile(page, "Ledger Golem")).toBeVisible();
  await expect(tile(page, "Ledger Relic")).toHaveCount(0);
});

test("digital versions: an Arena-only card can't be added, and its paper namesake still can", async ({ page }) => {
  await searchLedger(page);
  await chooseVersion(page, "All");
  const before = await deckCount(page);
  const reason = "This card is only on Arena, so it can't go in a paper deck or wishlist.";
  const dialog = page.getByRole("dialog", { name: /Add .* to a deck or wishlist/ });

  await tile(page, "Ledger Sprite").locator(".add-to-deck-trigger").click();
  const menu = page.getByRole("menu", { name: "Add Ledger Sprite" });
  await expect(menu.getByRole("menuitem")).toHaveText([reason]);
  await expect(menu.getByRole("menuitem")).toBeFocused();
  await look(page, "tile-refusal");
  await page.keyboard.press("Enter");
  await expect(dialog).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await expect(tile(page, "Ledger Sprite").locator(".add-to-deck-trigger")).toBeFocused();
  await tile(page, "Ledger Sprite").click({ button: "right" });
  await expect(menu.getByRole("menuitem")).toHaveText([reason]);
  await page.keyboard.press("Escape");

  await page.getByRole("button", { name: "Open Ledger Sprite card details", exact: true }).click();
  const view = page.locator("dialog.card-view");
  await expect(view).toContainText(reason);
  await expect(view.getByRole("button", { name: "Add to wishlist" })).toBeDisabled();
  await expect(view.locator(".add-to-deck-trigger").first()).toBeDisabled();
  // Its one printing is the Arena one, shown with its set and number and labeled once.
  await expect(view.locator(".card-view-printing")).toContainText("Digital Fixture Set#2");
  expect(await tags(view)).toEqual(["Arena"]);
  await look(page, "card-detail");
  expect(await deckCount(page)).toBe(before);

  await searchLedger(page);
  await tile(page, "Ledger Golem").locator(".add-to-deck-trigger").click();
  await page.getByRole("menuitem", { name: "Add to new deck…" }).click();
  await dialog.getByRole("textbox", { name: "Deck name" }).fill("Digital versions fixture");
  await dialog.getByRole("button", { name: "Create and add" }).click();
  await expect(dialog.getByRole("status")).toContainText("Added to new deck “Digital versions fixture”");
  expect(await deckCount(page)).toBe(before + 1);
});
