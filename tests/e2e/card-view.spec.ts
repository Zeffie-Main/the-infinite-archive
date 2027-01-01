import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";

const view = (page: Page) => page.locator("dialog.card-view");
const tile = (page: Page, name: string) => page.getByRole("button", { name: `Open ${name} card details` }).first();

async function searchCards(page: Page, term: string) {
  await page.goto("/#cards");
  const input = page.locator("#catalog-search");
  await input.fill(term);
  await input.press("Enter");
  await expect(page.locator(".card-directory-select").first()).toBeVisible();
}

const picture = (route: { fulfill: (response: object) => Promise<void> }) =>
  route.fulfill({
    status: 200,
    contentType: "image/svg+xml",
    body: '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="420"><rect width="300" height="420" fill="#244236"/></svg>',
  });

test("a card opens over the kept list, steps with arrows, and closes back to its tile", async ({ page }) => {
  // The commander filter facts are not part of the card, so the view opens without them.
  await page.route("**/api/cards/commander-context**", (route) => route.fulfill({ status: 503, json: { error: "x" } }));
  await searchCards(page, "Fixture Art");
  const names = await page
    .locator(".card-directory-select")
    .evaluateAll((tiles) => tiles.map((item) => item.getAttribute("aria-label")!.slice(5, -13)));
  expect(names.length).toBeGreaterThan(3);
  const opener = tile(page, names[1]!);
  await opener.scrollIntoViewIfNeeded();
  const scrolled = await page.evaluate(() => window.scrollY);
  await opener.click();
  await expect(view(page).getByRole("heading", { name: names[1]! })).toBeVisible();
  await expect(page.getByRole("dialog", { name: names[1]! })).toBeVisible();
  // The list stays behind the view.
  await expect(page.locator(".card-directory-select").first()).toBeVisible();
  expect((await new AxeBuilder({ page }).include("dialog.card-view").analyze()).violations).toEqual([]);

  await page.keyboard.press("ArrowRight");
  await expect(view(page).getByRole("heading", { name: names[2]! })).toBeVisible();
  await view(page).getByRole("button", { name: "Next card" }).click();
  await expect(view(page).getByRole("heading", { name: names[3]! })).toBeVisible();
  // Quick clicks step twice and never count as selecting text or the picture.
  await view(page).getByRole("button", { name: "Previous card" }).dblclick({ delay: 60 });
  await expect(view(page).getByRole("heading", { name: names[1]! })).toBeVisible();
  expect(await page.evaluate(() => getSelection()?.type)).not.toBe("Range");
  await view(page).getByRole("button", { name: "Next card" }).dblclick({ delay: 60 });
  await expect(view(page).getByRole("heading", { name: names[3]! })).toBeVisible();
  expect(await page.evaluate(() => getSelection()?.type)).not.toBe("Range");
  await page.keyboard.press("ArrowLeft");
  await view(page).getByRole("button", { name: "Previous card" }).click();
  await expect(view(page).getByRole("heading", { name: names[1]! })).toBeVisible();
  // One quick click too many at the first card leaves the card open.
  await view(page).getByRole("button", { name: "Previous card" }).dblclick({ delay: 60 });
  await expect(view(page).getByRole("heading", { name: names[0]! })).toBeVisible();
  await expect(view(page).getByRole("button", { name: "Previous card" })).toHaveCount(0);
  await page.keyboard.press("ArrowRight");
  await expect(view(page).getByRole("heading", { name: names[1]! })).toBeVisible();

  await page.keyboard.press("Escape");
  await expect(view(page)).toBeHidden();
  await expect(opener).toBeFocused();
  await expect(page.locator("#catalog-search")).toHaveValue("Fixture Art");
  expect(await page.evaluate(() => window.scrollY)).toBe(scrolled);

  await opener.click();
  await expect(view(page).locator(".card-view-facts")).toBeVisible();
  await page.mouse.click(8, 400);
  await expect(view(page)).toBeHidden();
  await expect(opener).toBeFocused();
});

test("opening Rulings with the keyboard shows the count and first date", async ({ page }) => {
  await page.route(/\/api\/cards\/[^/]+\/rulings$/u, (route) =>
    route.fulfill({
      status: 200,
      json: {
        state: "ready",
        updatedAt: "2026-12-29T17:00:34.236-05:00",
        rulings: [
          { publishedAt: "2025-02-07", source: "wotc", comment: "Fixture ruling one." },
          { publishedAt: "2024-01-02", source: "scryfall", comment: "Fixture note two." },
          ...Array.from({ length: 28 }, (_, index) => ({
            publishedAt: "2023-01-02",
            source: "wotc",
            comment: `Fixture ruling ${index + 3}. ${"It fills more than one line of the list. ".repeat(4)}`,
          })),
        ],
      },
    }),
  );
  await searchCards(page, "Fixture Hush");
  await tile(page, "Fixture Hush").click();
  const rulings = view(page).locator(".card-rulings");
  const summary = rulings.locator("summary");
  await expect(summary).toHaveText("Rulings 30");
  await expect(rulings).not.toHaveAttribute("open", "");
  await summary.focus();
  await page.keyboard.press("Enter");
  await expect(rulings).toHaveAttribute("open", "");
  await expect(rulings.locator(".card-rulings-item time").first()).toHaveText("Feb 7, 2025");
  await expect(rulings).toContainText("Rulings from Scryfall, as of Dec 29, 2026.");
  // The open list never slides under the buttons above it.
  const box = async (selector: string) => (await view(page).locator(selector).boundingBox())!;
  const [actions, open] = [await box(".card-view-actions"), await box(".card-rulings")];
  expect(actions.y + actions.height).toBeLessThanOrEqual(open.y);
});

test("Escape and arrows inside the add menu leave the card open", async ({ page }) => {
  await searchCards(page, "Fixture Art");
  await page.locator(".card-directory-select").first().click();
  await expect(view(page).locator(".card-view-facts")).toBeVisible();
  const add = view(page).locator(".card-view-actions button").first();
  const heading = await view(page).getByRole("heading").first().textContent();
  await add.click();
  const panel = page.locator('.add-to-deck-panel, [role="menu"]').first();
  await expect(panel).toBeVisible();
  await page.keyboard.press("ArrowRight");
  await expect(view(page).getByRole("heading").first()).toHaveText(heading!);
  await page.keyboard.press("Escape");
  await expect(panel).toBeHidden();
  await expect(view(page)).toBeVisible();
});

test("a printing opens in place and a picture that is not on this PC says so", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("mtg-tool.printing-languages.v1", "on"));
  await page.route("**/api/images/**", (route) => route.fulfill({ status: 404 }));
  await searchCards(page, "Fixture Dawn");
  await tile(page, "Fixture Dawn // Fixture Dusk").click();
  const grid = view(page).getByRole("region", { name: "Printings" });
  await expect(grid).toContainText("Printings 2");
  const other = grid.locator('.card-view-tile button[aria-pressed="false"]');
  await expect(other).toHaveCount(1);
  await expect(grid.getByRole("img", { name: /image unavailable; not cached locally/ }).first()).toBeVisible();
  const label = (await other.getAttribute("aria-label"))!;
  await other.click();
  await expect(grid.getByRole("button", { name: label })).toHaveAttribute("aria-pressed", "true");
  await expect(view(page).locator(".card-view-number")).toContainText(/#\S+/);
  expect(label).toContain((await view(page).locator(".card-view-number").textContent())!.split(" ")[0]);
  // Changing the printing is not a step in the browser history.
  await page.goBack();
  await expect(view(page)).toBeHidden();
});

test("printing size and order stay inside the expanded card view @mobile", async ({ page }) => {
  await page.route("**/api/images/**", picture);
  await page.route("**/api/cards/printing-picker?**", async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    body.variants = Array.from({ length: 15 }, (_, index) => ({
      ...body.variants[0],
      printingId: `30000000-0000-4000-8000-${String(910000 + index).padStart(12, "0")}`,
      collectorNumber: String(index + 1),
      languages: undefined,
      comparisonPrice:
        index < 2 ? { state: "known", amount: index ? "2" : "10", observationId: 1 } : { state: "missing" },
      releasedAt:
        index < 2
          ? { state: "known", value: index ? "2025-01-01" : "2024-01-01" }
          : { state: "unknown", reason: "not-in-source" },
    }));
    await route.fulfill({ response, json: body });
  });
  await searchCards(page, "Fixture Hush");
  await tile(page, "Fixture Hush").click();
  const region = view(page).getByRole("region", { name: "Printings" });
  const sort = region.getByRole("combobox", { name: "Sort printings" });
  const size = region.getByRole("combobox", { name: "Printing size" });
  const selected = region.locator('.card-view-tile button[aria-pressed="true"]');
  const first = region.locator(".card-view-caption span").first();
  await region.getByRole("button", { name: /#1$/ }).click();
  await expect(selected).toHaveAttribute("aria-label", /#1$/);
  const compact = await selected.evaluate((tile) => tile.clientWidth);
  await size.selectOption("regular");
  expect(await selected.evaluate((tile) => tile.clientWidth)).toBeGreaterThan(compact);
  await size.selectOption("compact");
  await sort.focus();
  await sort.press("ArrowDown");
  await expect(first).toHaveText("#2");
  await sort.selectOption("price-desc");
  await expect(first).toHaveText("#1");
  await sort.selectOption("newest");
  await expect(first).toHaveText("#2");
  await sort.selectOption("oldest");
  await expect(first).toHaveText("#1");
  await expect(selected).toHaveAttribute("aria-label", /#1$/);
  await expect(sort).toBeFocused();
  const controlsBottom = await sort.evaluate((node) => node.getBoundingClientRect().bottom);
  expect(await region.locator(".card-view-grid").evaluate((node) => node.getBoundingClientRect().top)).toBeGreaterThan(
    controlsBottom,
  );
  for (const container of [view(page), region.locator("header"), region.locator(".card-view-grid")]) {
    expect(await container.evaluate((node) => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
  }
  expect((await new AxeBuilder({ page }).include(".card-view-printings").analyze()).violations).toEqual([]);
});

test("a link opens the view, and Back after a reload returns to the same search", async ({ page }) => {
  await searchCards(page, "Fixture Hush");
  await tile(page, "Fixture Hush").click();
  await expect(view(page).locator(".card-view-facts")).toBeVisible();
  const link = page.url();
  expect(new URL(link).hash).toMatch(/^#cards\/card\//);
  await page.reload();
  await expect(view(page).getByRole("heading", { name: "Fixture Hush" })).toBeVisible();
  await page.goBack();
  await expect(view(page)).toBeHidden();
  await expect(page.locator("#catalog-search")).toHaveValue("Fixture Hush");
  await expect(page.locator(".card-directory-select")).toHaveCount(1);
  await page.goForward();
  await expect(view(page).getByRole("heading", { name: "Fixture Hush" })).toBeVisible();

  // A link opened on its own has no list entry behind it, so closing lands on the list.
  const fresh = await page.context().newPage();
  await fresh.goto(link);
  await expect(view(fresh).getByRole("heading", { name: "Fixture Hush" })).toBeVisible();
  await view(fresh).getByRole("button", { name: "Close card" }).click();
  await expect(view(fresh)).toBeHidden();
  expect(new URL(fresh.url()).hash).toBe("#cards");
  await expect(fresh.locator(".card-directory-select").first()).toBeVisible();
});

test("the card text is shown in full, and the actions stay in view while the printings scroll", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.route("**/api/images/**", picture);
  // 150 printings, more than two pages of tiles, and a long text.
  const number = (index: number) => `30000000-0000-4000-8000-${String(900_000 + index).padStart(12, "0")}`;
  await page.route("**/api/cards/printing-picker?**", async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    body.faces[0].oracleText = Array.from({ length: 12 }, (_, index) => `Line ${index + 1} of the card text.`).join(
      "\n",
    );
    body.variants = Array.from({ length: 150 }, (_, index) => ({
      ...body.variants[0],
      printingId: number(index),
      collectorNumber: String(index + 1),
      languages: undefined,
    }));
    await route.fulfill({ response, json: body });
  });
  await searchCards(page, "Fixture Hush");
  await tile(page, "Fixture Hush").click();
  await expect(view(page).locator(".card-view-tile")).toHaveCount(60);
  await expect(view(page).getByText("Line 12 of the card text.")).toBeInViewport({ ratio: 1 });
  const card = new URL(page.url()).hash.split("?")[0];

  // The printing the card is opened on comes first.
  await page.goto("about:blank");
  await page.goto(`/${card}?printing=${number(119)}`);
  const selected = view(page).locator('.card-view-tile button[aria-pressed="true"]');
  await expect(selected).toHaveAttribute("aria-label", /#120$/);
  await expect(view(page).locator(".card-view-tile button").first()).toHaveAttribute("aria-label", /#120$/);

  const body = view(page).locator(".card-view-body");
  const scroll = () => body.evaluate((element) => element.scrollTop);
  await view(page).getByRole("combobox", { name: "Printing size" }).selectOption("small");
  await body.hover();
  await page.mouse.wheel(0, 1500);
  await expect.poll(scroll).toBeGreaterThan(1000);
  // The next page of tiles loads from the same scroll.
  await expect.poll(() => view(page).locator(".card-view-tile").count()).toBeGreaterThan(60);
  const actions = view(page).getByRole("button", { name: "Add to binder" });
  const sort = view(page).getByRole("combobox", { name: "Sort printings" });
  await expect(actions).toBeInViewport({ ratio: 1 });
  await expect(sort).toBeInViewport({ ratio: 1 });
  expect((await sort.boundingBox())!.y).toBeGreaterThan(
    (await actions.boundingBox())!.y + (await actions.boundingBox())!.height,
  );

  // Choosing a printing leaves the scroll alone.
  const before = await scroll();
  const box = (await body.boundingBox())!;
  await page.mouse.click(box.x + 40, box.y + box.height - 120);
  await expect(selected).not.toHaveAttribute("aria-label", /#120$/);
  expect(await scroll()).toBe(before);

  // A new order starts again at the first tiles, right under the heading.
  await sort.selectOption("newest");
  await expect(view(page).locator(".card-view-tile").first()).toBeInViewport({ ratio: 1 });
  await expect.poll(scroll).toBeLessThan(before);

  // Closed, the heading stays and nothing is left to scroll; the next visit opens closed as well.
  await view(page)
    .getByRole("button", { name: /^Printings 150/ })
    .click();
  await expect(view(page).locator(".card-view-tile")).toHaveCount(0);
  await page.reload();
  await expect(view(page).getByRole("button", { name: /^Printings 150/ })).toHaveAttribute("aria-expanded", "false");
});
