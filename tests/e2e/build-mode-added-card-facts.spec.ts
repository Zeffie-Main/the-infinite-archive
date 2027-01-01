import { expect, type Page, test } from "@playwright/test";
import { openSearchOptions } from "./build-search-helpers.js";
import { seedDeck } from "./build-seed.js";

const toggle = (page: Page) => page.getByRole("button", { name: "Build mode", exact: true });
const views = (page: Page) => page.getByRole("combobox", { name: "View", exact: true });
const search = (page: Page) => page.getByRole("searchbox", { name: "Search cards to add" });
const mainboard = (page: Page) => page.getByRole("region", { name: "Mainboard", exact: true });

async function addFixtureArt02(page: Page, quantity: number) {
  await openSearchOptions(page);
  await page.getByRole("spinbutton", { name: "Quantity" }).fill(String(quantity));
  await search(page).fill("Fixture Art 02");
  const result = page
    .getByRole("group", { name: "Card search results" })
    .getByRole("button")
    .filter({ hasText: "Fixture Art 02" });
  await expect(result).toBeEnabled({ timeout: 20_000 });
  await result.click();
}

async function expectLoadedImage(locator: ReturnType<Page["locator"]>) {
  const image = locator.locator("img");
  await expect(image).toBeVisible();
  await expect.poll(() => image.evaluate((node: HTMLImageElement) => node.naturalWidth)).toBeGreaterThan(0);
}

for (const quantity of [1, 10] as const) {
  test(`Build mode adds ${quantity} copies with their type group and image before Save @mobile`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    const { deckId } = await seedDeck(page, `Added card facts ${quantity} ${testInfo.project.name}`);
    const image = await page.request.get("/test-assets/card.svg");
    await page.route("**/api/images/**", (route) => route.fulfill({ response: image }));
    await page.goto(`/#decks/${deckId}`);
    await toggle(page).click();
    await expect(views(page)).toHaveValue("stacks");

    await addFixtureArt02(page, quantity);
    const added = page.getByRole("button", { name: `View Fixture Art 02 card details, quantity ${quantity}` });
    await expect(added).toBeVisible({ timeout: 20_000 });
    // The draft entry keeps the catalog's type group instead of falling into Unknown.
    const creature = mainboard(page)
      .locator(".build-type")
      .filter({ has: page.getByRole("heading", { level: 3, name: "Creature", exact: true }) });
    await expect(creature.getByRole("button", { name: /View Fixture Art 02 card details/ })).toBeVisible();
    await expectLoadedImage(added);

    for (const view of ["list", "columns"] as const) {
      await views(page).selectOption(view);
      const row = mainboard(page).locator(".deck-entry-row").filter({ hasText: "Fixture Art 02" });
      await expect(row).toBeVisible();
      await expect(row.locator(".deck-entry-thumbnail img")).toHaveAttribute(
        "src",
        /30000000-0000-4000-8000-000000000002/,
      );
      await expectLoadedImage(row.locator(".deck-entry-thumbnail"));
    }

    // Adding stays a draft: the saved revision still holds only the seeded card.
    const saved = (await (await page.request.get(`/api/decks/${deckId}`)).json()).document.version;
    expect(saved.entries.map((entry: { name: string }) => entry.name)).toEqual(["Fixture Art 01"]);
  });
}

test("Build mode names an added card when its facts request fails @mobile", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const { deckId } = await seedDeck(page, `Added card facts failure ${testInfo.project.name}`);
  await page.route(`**/api/decks/${deckId}/versions/*/facts`, (route) =>
    route.request().method() === "POST"
      ? route.fulfill({ status: 500, json: { error: "Fixture facts failure" } })
      : route.continue(),
  );
  await page.goto(`/#decks/${deckId}`);
  await toggle(page).click();
  await addFixtureArt02(page, 1);

  await expect(page.locator(".build-facts-unavailable")).toContainText("Card details are unavailable");
  const added = page.getByRole("button", { name: "View Fixture Art 02 card details, quantity 1" });
  await expect(added).toBeVisible({ timeout: 20_000 });
  await expect(added.locator(".card-stack-placeholder")).toHaveText("Fixture Art 02");
  // The failed facts read is not a silent Unknown column: the loose cards stay named.
  const fellBack = mainboard(page)
    .locator(".build-type")
    .filter({ has: page.getByRole("heading", { level: 3, name: "Card details unavailable", exact: true }) });
  await expect(fellBack.getByRole("button", { name: /View Fixture Art 02 card details/ })).toBeVisible();
  await expect(page.getByRole("heading", { level: 3, name: "Unknown", exact: true })).toHaveCount(0);
});
