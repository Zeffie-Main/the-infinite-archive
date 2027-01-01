import AxeBuilder from "@axe-core/playwright";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { continueCollectionImport, revealCollectionImport } from "./collection-import-helpers.js";
import { openEditableList } from "./deck-actions-helpers.js";

function overlaps(
  a: { x: number; y: number; width: number; height: number },
  b: { x: number; y: number; width: number; height: number },
) {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}

/** The arrow is the first thing in the pinned bar, one square icon, clear of the search input. */
async function check(page: Page, back: Locator, bar: Locator, input: Locator) {
  await expect(back).toBeVisible();
  expect(await bar.evaluate((element) => getComputedStyle(element).position)).toBe("sticky");
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
  const top = (await page.locator(".topbar").boundingBox())!.height;
  const barBox = (await bar.boundingBox())!;
  const backBox = (await back.boundingBox())!;
  const inputBox = (await input.boundingBox())!;
  expect(Math.abs(barBox.y - top)).toBeLessThanOrEqual(2);
  expect(Math.abs(backBox.x - barBox.x)).toBeLessThanOrEqual(2);
  expect(backBox.y).toBeGreaterThanOrEqual(top - 1);
  expect(backBox.y + backBox.height).toBeLessThanOrEqual((await page.viewportSize())!.height);
  // One square icon: it never wraps or stretches.
  expect(backBox.width).toBeGreaterThanOrEqual(28);
  expect(backBox.width).toBeLessThanOrEqual(56);
  expect(Math.abs(backBox.width - backBox.height)).toBeLessThanOrEqual(2);
  expect(overlaps(backBox, inputBox)).toBe(false);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(
    true,
  );
  await page.evaluate(() => window.scrollTo(0, 0));
}

/** The rounded arrow fills its button, so it is as tall as the adjacent search box. */
async function expectIconMatchesField(back: Locator, field: Locator) {
  const [iconBox, fieldBox] = [await back.locator("svg").boundingBox(), await field.boundingBox()];
  expect(iconBox).not.toBeNull();
  expect(fieldBox).not.toBeNull();
  expect(Math.abs(iconBox!.height - fieldBox!.height)).toBeLessThanOrEqual(2);
  expect(Math.abs(iconBox!.width - iconBox!.height)).toBeLessThanOrEqual(2);
}

test("Back leaves an open set for the set list in Cards", async ({ page }) => {
  await page.goto("/#home");
  await page.goto("/#cards");
  await page.getByRole("button", { name: "Set", exact: true }).click();
  const search = page.getByRole("searchbox", { name: "Set name or code" });
  await search.fill("LORE");
  const set = page.locator(".set-option").filter({ hasText: "LORE" }).first();
  const toSets = page.getByRole("button", { name: "Back to sets", exact: true });
  await set.click();
  await expect(toSets).toBeVisible();
  await page.goBack();
  await expect(set).toBeVisible();
  await expect(search).toHaveValue("LORE");
  await page.goForward();
  await expect(toSets).toBeVisible();
  // The arrow on the screen takes the same step, so the next Back leaves Cards.
  await toSets.click();
  await expect(set).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(/#home$/);
});

test("back controls are icon-only arrows in the pinned search bar @mobile", async ({ page }, info) => {
  const width = info.project.name === "chromium-mobile" ? 390 : 1280;
  await page.setViewportSize({ width, height: 600 });
  await page.goto("/#cards");
  await page.locator("#catalog-search").fill("Fixture");
  await page.locator("#catalog-search").press("Enter");
  const back = page.getByRole("button", { name: "Back to all cards", exact: true });
  await expect(back).toHaveAttribute("title", "Back to all cards");
  await expect(back).not.toHaveText(/Back to/);
  await check(page, back, page.locator(".cards-screen .search-panel"), page.locator("#catalog-search"));
  await expectIconMatchesField(back, page.locator(".cards-screen .search-field"));
  await page.screenshot({ path: info.outputPath(`cards-back-${width}.png`) });

  // The keyboard focus-visible ring is a visible outline, not a text restyle.
  await back.focus();
  await page.keyboard.press("Shift+Tab");
  await expect(back).not.toBeFocused();
  await page.keyboard.press("Tab");
  await expect(back).toBeFocused();
  expect(await back.evaluate((node) => node.matches(":focus-visible"))).toBe(true);
  expect(
    await back.evaluate((node) => {
      const style = getComputedStyle(node);
      return style.outlineStyle === "solid" && style.outlineWidth !== "0px";
    }),
  ).toBe(true);
  expect(
    (await new AxeBuilder({ page }).include(".cards-screen .search-panel").analyze()).violations.filter(
      ({ impact }) => impact === "serious" || impact === "critical",
    ),
  ).toEqual([]);
  await page.keyboard.press("Enter");
  await expect(back).toHaveCount(0);

  await page.goto("/#collection");
  const panel = await revealCollectionImport(page);
  await panel.getByLabel("From file").setInputFiles({
    name: "fixture.csv",
    mimeType: "text/csv",
    buffer: Buffer.from(
      "Name,Scryfall ID,Quantity,Finish\nFixture Dawn // Fixture Dusk,20000000-0000-4000-8000-000000000001,1,nonfoil",
    ),
  });
  await continueCollectionImport(page);
  await panel.getByRole("button", { name: "Import", exact: true }).click();
  await expect(panel).toBeHidden();
  await page.getByRole("link", { name: "Main collection", exact: true }).click();
  const collection = page.locator(".collection-page:not(.collection-overview):visible");
  const bar = collection.locator(".browse-hero-copy");
  const toCollections = collection.getByRole("button", { name: "Back to collections", exact: true });
  await expect(toCollections).toHaveAttribute("title", "Back to collections");
  await check(page, toCollections, bar, collection.getByLabel("Card name", { exact: true }));
  await expectIconMatchesField(toCollections, bar.locator(".search-field"));
  await collection.getByRole("button", { name: "Set", exact: true }).click();
  await collection.getByLabel("Set name or code", { exact: true }).fill("TST");
  await collection.locator(".collection-set-option").first().click();
  await check(
    page,
    collection.getByRole("button", { name: "Back to sets", exact: true }),
    bar,
    collection.locator(".search-field input"),
  );
  // The browser's Back (a mouse's back button) leaves the set for the set list, not for the binders (#2426).
  const openSetArrow = collection.getByRole("button", { name: "Back to sets", exact: true });
  await page.goBack();
  await expect(openSetArrow).toBeHidden();
  await expect(collection.locator(".collection-set-option").first()).toBeVisible();
  await page.goForward();
  await expect(openSetArrow).toBeVisible();
  await openSetArrow.click();
  await expect(collection.locator(".collection-set-option").first()).toBeVisible();
  await collection.locator(".collection-set-option").first().click();
  // The binder-level arrow stays above the title while the pinned bar owns the set arrow.
  await expect(
    collection.locator(".collection-detail-header").getByRole("button", { name: "Back to collections", exact: true }),
  ).toBeVisible();
  await page.screenshot({ path: info.outputPath(`collection-back-to-sets-${width}.png`) });

  const health = await (await page.request.get("/api/health")).json();
  const created = await page.request.post("/api/decks", {
    headers: { Origin: new URL(page.url()).origin, "x-mtg-tool-write-token": health.writeToken },
    data: { title: `Back placement ${info.project.name}` },
  });
  expect(created.ok()).toBe(true);
  const id = (await created.json()).document.deckId;
  await page.goto(`/#decks/${id}`);
  await openEditableList(page);
  const deckBack = page.getByRole("button", { name: "Back to decks", exact: true });
  await expect(deckBack).toHaveAttribute("title", "Back to decks");
  const deckBar = page.locator(".build-bar");
  const deckSearch = page.locator("#deck-card-search");
  await expect(deckBar.getByRole("button", { name: "Back to decks", exact: true })).toBeVisible();
  await expectIconMatchesField(deckBack, deckSearch);
  // On the deck bar the arrow sits on the search row, not above it.
  const [backBox, inputBox] = await Promise.all([deckBack.boundingBox(), deckSearch.boundingBox()]);
  expect(Math.abs(backBox!.y - inputBox!.y)).toBeLessThanOrEqual(2);
  await page.screenshot({ path: info.outputPath(`deck-back-${width}.png`) });
});
