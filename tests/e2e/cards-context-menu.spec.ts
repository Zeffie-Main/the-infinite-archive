import { expect, type Page, test } from "@playwright/test";

/** The Set-mode printing list is the Cards route into an expanded card view. */
async function openFixturePrintingList(page: Page) {
  await page.goto("/#cards");
  await page.getByRole("button", { name: "Set", exact: true }).click();
  await page.getByRole("searchbox", { name: "Set name or code" }).fill("LORE");
  const setMatch = page.locator(".set-option").filter({ hasText: "LORE" }).first();
  await expect(setMatch).toBeVisible();
  await setMatch.click();
  await expect(page.getByRole("heading", { name: /LORE/ })).toBeVisible();
  await page.getByRole("button", { name: "List", exact: true }).click();
  const opener = page.getByRole("button", { name: "Open Fixture Lore card details" }).first();
  await expect(opener).toBeVisible();
  return opener;
}

test("Cards tile right-click opens the add-to-deck menu at the pointer", async ({ page }, testInfo) => {
  test.skip(
    testInfo.project.name === "chromium-mobile",
    "Right-click is a desktop pointer gesture; long-press stays out of scope.",
  );

  await page.goto("/#cards");
  const tiles = page.locator(".card-directory-option");
  await expect(tiles.first()).toBeVisible();
  const tile = tiles.first();
  const trigger = tile.locator(".add-to-deck-trigger");
  await expect(trigger).toBeVisible();
  const addMenu = page.getByRole("menu", { name: /^Add / });
  const dialog = page.getByRole("dialog", { name: /Add .* to a deck or wishlist/ });

  // The + menu is the reference: same items, Escape closes and returns focus.
  await trigger.click();
  await expect(addMenu).toBeVisible();
  const plusItems = await addMenu.locator('[role="menuitem"]').allTextContents();
  expect(plusItems).toEqual(["Add to new deck…", "Add to existing deck…", "Add to binder…", "Add to wishlist…"]);
  expect(plusItems).toHaveLength(4);
  await page.keyboard.press("Escape");
  await expect(addMenu).toHaveCount(0);
  await expect(trigger).toBeFocused();

  const rightClickTile = async () => {
    // #275 pins the Cards search controls over the scrolling list, so a tile
    // scrolled only until visible keeps its top edge underneath them. Centre it
    // without starting a smooth scroll that can dismiss the pointer menu.
    await tile.evaluate((element) => element.scrollIntoView({ block: "center", behavior: "instant" }));
    await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    const box = await tile.boundingBox();
    if (!box) throw new Error("The first Cards tile has no bounding box.");
    const x = box.x + Math.min(40, box.width / 2);
    const y = box.y + box.height / 2;
    expect(
      await tile.evaluate(
        (element, point) => {
          const target = document.elementFromPoint(point[0]!, point[1]!);
          return Boolean(target && (target === element || element.contains(target)));
        },
        [x, y],
      ),
      "the right-click point must land on the tile, not the pinned controls",
    ).toBe(true);
    await page.mouse.click(x, y, { button: "right" });
    return { x, y };
  };

  // Record whether the tile's contextmenu handler suppressed the native menu.
  await page.evaluate(() => {
    const state = window as Window & { contextMenuDefaultPrevented?: boolean | null };
    state.contextMenuDefaultPrevented = null;
    document.addEventListener(
      "contextmenu",
      (event) => {
        state.contextMenuDefaultPrevented = event.defaultPrevented;
      },
      { once: true },
    );
  });

  const point = await rightClickTile();
  await expect(addMenu).toBeVisible();
  expect(
    await page.evaluate(
      () => (window as Window & { contextMenuDefaultPrevented?: boolean | null }).contextMenuDefaultPrevented,
    ),
  ).toBe(true);
  expect(await addMenu.locator('[role="menuitem"]').allTextContents()).toEqual(plusItems);
  const menuBox = await addMenu.boundingBox();
  expect(menuBox).not.toBeNull();
  expect(Math.abs(menuBox!.x - point.x)).toBeLessThanOrEqual(2);
  expect(Math.abs(menuBox!.y - point.y)).toBeLessThanOrEqual(2);

  // Choosing an item runs the same flow as the + menu.
  await addMenu.getByRole("menuitem", { name: "Add to new deck…" }).click();
  const deckName = dialog.getByRole("textbox", { name: "Deck name" });
  await expect(deckName).toBeVisible();
  const title = `right-click-${testInfo.project.name}-${Date.now().toString(36)}`;
  await deckName.fill(title);
  await dialog.getByRole("button", { name: "Create and add" }).click();
  await expect(dialog.getByRole("status")).toContainText(`Added to new deck “${title}” on the Mainboard.`);

  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();

  // Outside click closes the pointer-opened menu as well.
  await rightClickTile();
  await expect(addMenu).toBeVisible();
  await page.mouse.click(10, 10);
  await expect(addMenu).toHaveCount(0);

  // A focused tile control keeps the keyboard path: Shift+F10 emits the same contextmenu.
  await tile.locator(".card-directory-select").focus();
  await page.keyboard.press("Shift+F10");
  await expect(addMenu).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(addMenu).toHaveCount(0);
});

test("cards context menu: a slow card opens at once as a named, closable view", async ({ page }) => {
  const opener = await openFixturePrintingList(page);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(/\/api\/cards\/printing(s|-picker)\?/, async (route) => {
    await gate;
    await route.continue();
  });
  await opener.click();
  const view = page.locator("dialog.card-view");
  await expect(view).toBeVisible();
  await expect(view.getByRole("status")).toHaveText("Loading…");
  await expect(view.getByRole("button", { name: "Close card" })).toBeVisible();
  release();
  await expect(view.locator(".card-view-facts")).toBeVisible({ timeout: 15_000 });
  await expect(view.getByText("Loading")).toHaveCount(0);
});

test("cards context menu: a card that fails to load says so and can be retried", async ({ page }) => {
  const opener = await openFixturePrintingList(page);
  const reads = /\/api\/cards\/printing(s|-picker)\?/;
  await page.route(reads, (route) =>
    route.fulfill({
      status: 500,
      contentType: "application/json",
      body: JSON.stringify({ error: "fixture preview failure" }),
    }),
  );
  await opener.click();
  const failed = page.getByRole("dialog", { name: "Card is unavailable" });
  await expect(failed.getByRole("alert")).toBeVisible();
  await page.unroute(reads);
  await failed.getByRole("button", { name: "Retry" }).click();
  const dialog = page.locator("dialog.card-view");
  await expect(dialog.locator(".card-view-facts")).toBeVisible();
  await dialog.getByRole("button", { name: "Close card" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page).toHaveURL(/#cards$/);
});

test("a set code typed in the search box and Enter opens the set", async ({ page }) => {
  await page.goto("/#cards");
  await page.getByRole("button", { name: "Set", exact: true }).click();
  const box = page.getByRole("searchbox", { name: "Set name or code" });
  await box.fill("LORE");
  // Enter does nothing until the grid answers the typed text.
  await expect(page.locator(".set-option-code").first()).toHaveText("LORE");
  await box.press("Enter");
  await expect(page.getByRole("heading", { name: /LORE/ })).toBeVisible();
  await expect(page.locator(".eyebrow", { hasText: "Exact set" })).toHaveCount(0);
  await expect(box).toHaveValue("LORE");
});

test("a set page sorts by price, filters by one booster pill and shows the ownership line", async ({ page }) => {
  await openFixturePrintingList(page);
  await expect(page.getByRole("heading", { name: "Set printings" })).toBeVisible();
  await expect(page.getByLabel("Sort by")).toHaveValue("number");
  const priced = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/api/sets/printings" &&
      new URL(response.url()).searchParams.get("sort") === "price",
  );
  await page.getByLabel("Sort by").selectOption("price");
  const priceResponse = await priced;
  expect(priceResponse.ok()).toBeTruthy();
  expect(new URL(priceResponse.url()).searchParams.get("direction")).toBe("desc");
  await expect(page.getByRole("button", { name: "Sort descending" })).toBeVisible();

  const filtered = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/api/sets/printings" &&
      new URL(response.url()).searchParams.get("booster") === "regular",
  );
  await page.getByRole("button", { name: "Regular boosters", exact: true }).click();
  const filteredResponse = await filtered;
  expect(filteredResponse.ok()).toBeTruthy();
  const summary = page.locator(".results-heading p");
  await expect(summary).toContainText("cards from regular boosters");
  await expect(summary).toContainText("1 other printing is left out (1 with an unknown booster).");
});
