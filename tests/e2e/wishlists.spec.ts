import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";

const PIXEL =
  '<svg xmlns="http://www.w3.org/2000/svg" width="488" height="680"><rect width="488" height="680" fill="#3a3a3a"/></svg>';

const axeClean = async (page: Page, include: string) => {
  const { violations } = await new AxeBuilder({ page }).include(include).analyze();
  expect(violations.map(({ id, nodes }) => [id, nodes.map(({ target }) => target)])).toEqual([]);
};
/** Wishlists other tests left in the shared store are removed, so each test starts from the empty tab. */
async function clearWishlists(page: Page) {
  const { writeToken } = await (await page.request.get("/api/health")).json();
  const headers = { Origin: "http://127.0.0.1:4311", "x-mtg-tool-write-token": writeToken };
  const { wishlists, catalogReview } = await (await page.request.get("/api/wishlists")).json();
  for (const { wishlistId, revision } of wishlists)
    await page.request.delete(`/api/wishlists/${wishlistId}`, {
      headers,
      data: { expectedRevision: revision, expectedCatalogReview: catalogReview },
    });
}
async function create(page: Page, name: string) {
  await page.getByRole("button", { name: "New wishlist" }).click();
  const dialog = page.getByRole("dialog", { name: "New wishlist" });
  await dialog.getByLabel("Name", { exact: true }).fill(name);
  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { level: 1, name })).toBeVisible();
}
async function add(page: Page, name: string) {
  const search = page.getByRole("searchbox", { name: "Search cards to add" });
  await search.fill(name);
  await page
    .getByRole("listbox", { name: "Card search results" })
    .or(page.getByLabel("Card search results"))
    .getByRole("button", { name: new RegExp(name) })
    .first()
    .click();
  await expect(row(page, name)).toBeVisible();
  await expect(search).toBeFocused();
}
const row = (page: Page, name: string) => page.locator(".wishlist-page .deck-entry-row").filter({ hasText: name });
/** Notes, printings and owned copies are under each card in the List view; a wishlist starts with full cards. */
const listView = (page: Page) => page.getByRole("button", { name: "List", exact: true }).click();
const note = (page: Page, name: string) => page.getByRole("textbox", { name: `Note for ${name}` });

test.beforeEach(async ({ page }) => {
  await page.route("**/api/images/**", (route) => route.fulfill({ contentType: "image/svg+xml", body: PIXEL }));
  await clearWishlists(page);
  await page.goto("/#wishlist");
});

test("a wishlist is created, filled, changed and deleted like a deck", async ({ page }) => {
  await expect(page.getByRole("heading", { name: "No wishlists yet" })).toBeVisible();
  await axeClean(page, ".wishlist-screen");
  await create(page, "Modern staples");
  await expect(page).toHaveURL(/#wishlist\/[0-9a-f-]{36}$/u);
  await expect(page.getByText("No cards yet.")).toBeVisible();

  await add(page, "Island");
  await add(page, "Fixture Art 01");
  await expect(page.getByRole("button", { name: "Columns", exact: true })).toHaveAttribute("aria-pressed", "true");
  await listView(page);
  await expect(page.getByLabel("Wishlist totals")).toContainText("2 cards");
  await expect(row(page, "Island")).toContainText("You own");

  await page.getByRole("button", { name: "Change printing of Island: Any printing" }).click();
  const picker = page.getByRole("dialog", { name: "Change printing" });
  await picker.getByRole("button", { name: /^Choose IS2 I02/u }).click();
  await expect(picker).toBeHidden();
  const printing = page.getByRole("button", { name: /^Change printing of Island: IS2 I02/u });
  await expect(printing).toBeFocused();

  await note(page, "Island").fill("For the blue deck");
  await note(page, "Island").press("Enter");
  await row(page, "Island").hover();
  await page.getByRole("button", { name: "Increase Island quantity" }).click();
  await expect(page.getByLabel("Wishlist totals")).toContainText("3 cards");
  await axeClean(page, ".wishlist-page");

  await page.reload();
  await expect(note(page, "Island")).toHaveValue("For the blue deck");
  await expect(printing).toBeVisible();
  await expect(page.getByLabel("Wishlist totals")).toContainText("3 cards");

  await page.getByRole("button", { name: "Remove Fixture Art 01" }).click();
  await expect(row(page, "Fixture Art 01")).toHaveCount(0);
  await expect(row(page, "Island")).toBeFocused();
  await page.getByRole("button", { name: "Remove Island" }).click();
  const confirm = page.getByRole("dialog", { name: "Remove Island?" });
  await expect(confirm).toContainText("For the blue deck");
  await confirm.getByRole("button", { name: "Remove", exact: true }).click();
  await expect(page.getByRole("searchbox", { name: "Search cards to add" })).toBeFocused();

  await page.getByRole("button", { name: "Back to wishlists" }).click();
  await expect(page.getByRole("button", { name: /^Modern staples/u }).first()).toBeFocused();
  await page.getByRole("button", { name: "Modern staples options" }).click();
  await page.getByRole("menuitem", { name: "Delete" }).click();
  const question = page.getByRole("dialog", { name: "Delete “Modern staples”?" });
  await axeClean(page, "dialog[open]");
  await question.getByRole("button", { name: "Delete wishlist" }).click();
  await expect(page.getByRole("heading", { name: "No wishlists yet" })).toBeVisible();
  await expect(page.getByRole("button", { name: "New wishlist" })).toBeFocused();
});

test("boxes, their menu and the edit dialog work from the keyboard", async ({ page }) => {
  await create(page, "First");
  await page.getByRole("button", { name: "Back to wishlists" }).click();
  await create(page, "Second");
  await add(page, "Island");
  await page.getByRole("button", { name: "Back to wishlists" }).click();
  const second = page.locator(".deck-tile", { hasText: "Second" });
  await expect(second).toBeFocused();
  await axeClean(page, ".wishlist-screen");

  await page.keyboard.press("Shift+F10");
  await expect(page.getByRole("menuitem", { name: "Open" })).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Edit wishlist" });
  const longName = "Every card I still want for the pauper cube and the two decks after it";
  await dialog.getByLabel("Name", { exact: true }).fill(longName);
  await axeClean(page, "dialog[open]");
  await page.keyboard.press("Enter");
  await expect(dialog).toBeHidden();
  const renamed = page.locator(".deck-tile", { hasText: longName });
  await expect(renamed).toBeFocused();

  await page.keyboard.press("Shift+F10");
  const download = page.waitForEvent("download");
  await page.getByRole("menuitem", { name: "Export CSV" }).click();
  expect((await download).suggestedFilename()).toMatch(/\.csv$/u);

  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { level: 1, name: longName })).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await expect(page.locator(".wishlist-page .deck-bar-summary-name")).toBeInViewport({ ratio: 1 });
  await expect(page.getByRole("button", { name: "Wishlist actions" })).toBeInViewport({ ratio: 1 });
});

test("a second window's change is shown and the typed note is kept", async ({ page, context }) => {
  await create(page, "Shared");
  await add(page, "Island");
  await listView(page);
  const other = await context.newPage();
  await other.route("**/api/images/**", (route) => route.fulfill({ contentType: "image/svg+xml", body: PIXEL }));
  await other.goto(page.url());
  await note(other, "Island").fill("theirs");
  await note(other, "Island").press("Enter");
  await expect
    .poll(async () => {
      const id = page.url().split("/").at(-1);
      return (await (await page.request.get(`/api/wishlists/${id}`)).json()).items[0].note;
    })
    .toBe("theirs");

  await note(page, "Island").fill("mine");
  await note(page, "Island").press("Enter");
  await expect(page.getByRole("alert")).toContainText("changed in another window");
  await expect(note(page, "Island")).toHaveValue("mine");
  await axeClean(page, ".wishlist-page");
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByRole("alert")).toHaveCount(0);
  await page.reload();
  await expect(note(page, "Island")).toHaveValue("mine");
});

test("a card opens its details over the wishlist and closing returns to it", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 500 });
  await create(page, "Wanted");
  await add(page, "Island");
  await add(page, "Fixture Art 01");
  await add(page, "Fixture Art 02");
  await axeClean(page, ".wishlist-page");
  const thumbnail = (name: string) => row(page, name).locator("button.deck-entry-thumbnail");
  const preview = page.locator("dialog.card-view");
  const scrolled = () => page.evaluate(() => Math.round(window.scrollY));

  await thumbnail("Fixture Art 02").scrollIntoViewIfNeeded();
  await page.evaluate(() => window.scrollBy(0, 60));
  const before = await scrolled();
  expect(before).toBeGreaterThan(0);
  await thumbnail("Fixture Art 02").click();
  await expect(page).toHaveURL(/#wishlist\/[0-9a-f-]{36}\/printing\/[0-9a-f-]{36}\?entry=[0-9a-f-]{36}$/u);
  await expect(preview).toHaveAccessibleName(/^Fixture Art 02/u);
  await expect(preview.getByRole("button", { name: /^Add Fixture Art 02.* to a deck$/u })).toBeVisible();
  await expect(preview.getByRole("button", { name: "Add to binder" })).toBeVisible();
  await expect(preview.getByRole("button", { name: /wishlist/iu })).toHaveCount(0);
  await expect(preview.getByRole("group", { name: "Deck card editing" })).toHaveCount(0);
  // Alphabetical, as the list shows them.
  await preview.getByRole("button", { name: "Next card" }).click();
  await expect(preview).toHaveAccessibleName(/^Island/u);
  await preview.getByRole("button", { name: "Previous card" }).click();
  await expect(preview).toHaveAccessibleName(/^Fixture Art 02/u);
  await page.keyboard.press("Escape");
  await expect(preview).toHaveCount(0);
  await expect(page).toHaveURL(/#wishlist\/[0-9a-f-]{36}$/u);
  await expect(thumbnail("Fixture Art 02")).toBeFocused();
  expect(await scrolled()).toBe(before);

  await page.keyboard.press("Enter");
  await expect(preview).toHaveAccessibleName(/^Fixture Art 02/u);
  await page.goBack();
  await expect(preview).toHaveCount(0);
  await expect(thumbnail("Fixture Art 02")).toBeFocused();
  expect(await scrolled()).toBe(before);

  await page.keyboard.press("Enter");
  await expect(preview).toHaveAccessibleName(/^Fixture Art 02/u);
  await page.reload();
  await expect(preview).toHaveAccessibleName(/^Fixture Art 02/u);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("heading", { level: 1, name: "Wanted" })).toBeVisible();
  await expect(page).toHaveURL(/#wishlist\/[0-9a-f-]{36}$/u);

  // Its first card with a picture stands in for a cover.
  await page.getByRole("button", { name: "Back to wishlists" }).click();
  await expect(page.locator(".deck-tile", { hasText: "Wanted" }).locator("img.deck-tile-art")).toBeVisible();
});

test("a Cards tile can add its card to a new wishlist that then shows it", async ({ page }) => {
  await page.goto("/#cards");
  const tile = page.locator(".card-directory-option").first();
  await expect(tile).toBeVisible();
  const cardName = (await tile.locator("h3").textContent())?.trim() ?? "";
  await tile.locator(".add-to-deck-trigger").click();
  const addMenu = page.getByRole("menu", { name: /^Add / });
  await expect(addMenu).toBeVisible();
  await expect(addMenu.locator('[role="menuitem"]')).toHaveText([
    "Add to new deck…",
    "Add to existing deck…",
    "Add to binder…",
    "Add to wishlist…",
  ]);
  await addMenu.getByRole("menuitem", { name: "Add to wishlist…" }).click();
  const dialog = page.getByRole("dialog", { name: /Add .* to a deck or wishlist/ });
  await expect(dialog).toBeVisible();
  await dialog.getByLabel("Wishlist name").fill("Cards tile wishlist");
  await dialog.getByRole("button", { name: "Create and add" }).click();
  await expect(dialog.getByRole("status")).toContainText("Added to “Cards tile wishlist”.");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);

  await page.getByRole("navigation").getByRole("link", { name: "Wishlist" }).click();
  await page.locator(".deck-tile", { hasText: "Cards tile wishlist" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Cards tile wishlist" })).toBeVisible();
  await expect(row(page, cardName)).toBeVisible();
});

test("a missing wishlist says so and leads back", async ({ page }) => {
  await page.goto("/#wishlist/60000000-0000-4000-8000-00000000dead");
  await expect(page.getByRole("heading", { name: "This wishlist does not exist any more" })).toBeVisible();
  await page.getByRole("button", { name: "See all wishlists" }).click();
  await expect(page).toHaveURL(/#wishlist$/u);
});
