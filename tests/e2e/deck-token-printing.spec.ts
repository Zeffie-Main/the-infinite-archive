import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { seedDeck } from "./build-seed.js";

const tokenA = "20000000-0000-4000-8000-000000000003";
const tokenB = "20000000-0000-4000-8000-000000000004";
const tokenC = "20000000-0000-4000-8000-000000000005";
const tokenD = "20000000-0000-4000-8000-000000000006";
const creator = { oracleId: "40000000-0000-4000-8000-000000000001", name: "Fixture Art 01" };
const derivedToken = {
  relatedScryfallId: tokenA,
  name: "Fixture Extra",
  typeLine: "Token Creature — Fixture",
  image: { printingId: tokenA, faceIndex: -1 },
  creators: [creator],
};
const token = (printingId: string) => ({
  relatedScryfallId: printingId,
  name: "Fixture Extra",
  typeLine: "Token Creature — Fixture",
  image: { printingId, faceIndex: -1 },
});
const storedToken = token(tokenB);
const collectorNumber = (printingId: string) =>
  ({ [tokenA]: "T1", [tokenB]: "T2", [tokenC]: "T3", [tokenD]: "T4" })[printingId] ?? "T0";
const printing = (printingId: string, lang = "en") => ({
  printingId,
  name: "Fixture Extra",
  typeLine: "Token Creature — Fixture",
  setCode: "tst",
  setName: "Test Fixture Set",
  collectorNumber: collectorNumber(printingId),
  lang,
  faceIndex: -1,
  imageUrl: `/api/images/${printingId}/-1/small`,
});

async function stubTokenSurfaces(page: Page) {
  await page.route("**/api/cards/deck-tokens*", (route) => route.fulfill({ json: { tokens: [derivedToken] } }));
  await page.route("**/api/cards/token-printings*", (route) =>
    route.fulfill({
      json: {
        options: [printing(tokenA), printing(tokenB), printing(tokenC), printing(tokenD, "ja")],
      },
    }),
  );
  await page.route("**/api/cards/printings?*", async (route) => {
    const printingId = new URL(route.request().url()).searchParams.get("printingId") ?? "";
    if (![tokenA, tokenB, tokenC, tokenD].includes(printingId)) return route.continue();
    const unknown = { state: "unknown", reason: "not-in-source" };
    await route.fulfill({
      json: {
        state: "resolved",
        card: { canonicalName: "Fixture Extra", resolvedPrintingId: printingId },
        filters: {
          comparison: { currency: "USD", provider: "fixture", basis: "fixture", condition: null },
          asOf: "2026-02-01T00:00:00.000Z",
        },
        variants: [
          {
            printingId,
            canonicalName: "Fixture Extra",
            printedName: "Fixture Extra",
            setCode: "TST",
            setName: "Test Fixture Set",
            collectorNumber: collectorNumber(printingId),
            language: "en",
            releasedAt: { state: "known", value: "2026-02-01" },
            rarity: { state: "known", value: "common" },
            games: ["paper"],
            finish: "nonfoil",
            eligible: true,
            exclusionReasons: [],
            observations: [],
            images: [
              {
                faceIndex: -1,
                status: "highres_scan",
                smallUri: { state: "known", value: `https://example.test/${printingId}/small.jpg` },
                normalUri: { state: "known", value: `https://example.test/${printingId}/normal.jpg` },
              },
            ],
            textFaces: [
              {
                faceIndex: 0,
                oracleText: { state: "known", value: "Fixture Extra token text." },
                printedText: unknown,
                flavorText: unknown,
                oracleSource: { state: "known", value: printingId },
                printingSource: { state: "known", value: printingId },
              },
            ],
            comparisonPrice: { state: "missing" },
            isResolvedPrinting: true,
          },
        ],
        coverage: {
          totalPrintings: 1,
          totalVariants: 1,
          eligibleVariants: 1,
          knownComparisonPrices: 0,
          unknownComparisonPrices: 0,
          missingComparisonPrices: 1,
          conflictingObservations: 0,
          providers: [],
        },
      },
    });
  });
  // Token B's scans are missing. The picker and deck tile must still work.
  await page.route("**/api/images/**", (route) =>
    route.request().url().includes(tokenB)
      ? route.fulfill({ status: 404, body: "" })
      : route.fulfill({
          status: 200,
          contentType: "image/svg+xml",
          body: '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="420"><rect width="300" height="420" fill="#244236"/></svg>',
        }),
  );
}

const toggle = (page: Page) => page.getByRole("button", { name: /^Tokens and extras \(/ });
const tile = (page: Page, id: string) => page.locator(`li.build-token[data-token-id="${id}"]`);
const picker = (page: Page) => page.getByRole("dialog", { name: "Choose a printing for Fixture Extra" });
const versions = async (page: Page, deckId: string) =>
  (await (await page.request.get(`/api/decks/${deckId}`)).json()).document.version;
const savedVersion = (page: Page, deckId: string) =>
  page.waitForResponse(
    (response) =>
      response.request().method() === "POST" && new URL(response.url()).pathname === `/api/decks/${deckId}/versions`,
  );

async function choosePrintingFromMenu(page: Page, id: string, cards = 3) {
  await tile(page, id).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Change printing…" }).click();
  const dialog = picker(page);
  await expect(dialog).toBeVisible();
  await expect(dialog.locator(".deck-printing-sheet-card")).toHaveCount(cards);
  return dialog;
}

test("a saved deck token pick replaces the derived token, keeps its creators, survives reload and shows in Compare @mobile", async ({
  page,
}, testInfo) => {
  await stubTokenSurfaces(page);
  const { deckId } = await seedDeck(page, `Token printing ${testInfo.project.name}`);
  // The real route reads the authored fixture catalog; the browser test below stubs
  // more printings so the menu has different ones to choose.
  const realOptions = await (
    await page.request.get(
      "/api/cards/token-printings?name=Fixture%20Extra&typeLine=Token%20Creature%20%E2%80%94%20Fixture",
    )
  ).json();
  expect(realOptions.options).toEqual([printing(tokenA)]);
  await page.goto(`/#decks/${deckId}`);
  await toggle(page).click();

  // Keyboard focus on a card shows the same menu path and restores the tile control.
  const dialog = await choosePrintingFromMenu(page, tokenA);
  await page.keyboard.press("Escape");
  await expect(picker(page)).toHaveCount(0);
  await expect(tile(page, tokenA).getByRole("button", { name: "View Fixture Extra card details" })).toBeFocused();

  const reopened = await choosePrintingFromMenu(page, tokenA);
  await expect(reopened.getByRole("button", { name: "Current TST T1 Regular" })).toBeVisible();
  const chosen = reopened.locator(`[data-printing-id="${tokenB}"]`);
  await expect(chosen).toBeVisible();
  // The failed small image leaves the token name in its place, never a broken image.
  await expect(chosen.locator(".deck-printing-art-fallback")).toHaveText("Fixture Extra");
  expect((await new AxeBuilder({ page }).include(".deck-printing-sheet").analyze()).violations).toEqual([]);

  const saved = savedVersion(page, deckId);
  await chosen.getByRole("button", { name: "Choose TST T2 Regular" }).click();
  expect((await saved).ok()).toBe(true);
  await expect(dialog).toHaveCount(0);

  const stored = await versions(page, deckId);
  expect(stored.tokens).toEqual([{ ...storedToken, replaces: tokenA }]);
  expect(stored.revision).toBe(3);

  await page.reload();
  await toggle(page).click();
  // The replacement takes the old token's place: exactly one Bird tile, with its creators.
  await expect(tile(page, tokenB)).toBeVisible();
  await expect(tile(page, tokenA)).toHaveCount(0);
  await expect(tile(page, tokenB).getByText("Made by 1 card")).toBeVisible();
  const fallbackTile = tile(page, tokenB).getByRole("button", { name: "View Fixture Extra card details" });
  await expect(fallbackTile.locator(".build-token-placeholder")).toHaveText("Fixture Extra");

  await page.getByText("Version history", { exact: true }).click();
  await page.getByRole("button", { name: "Compare saved versions", exact: true }).click();
  const comparison = page.getByRole("dialog", { name: "Compare saved versions", exact: true });
  await expect(comparison.getByText("Tokens and extras changed.", { exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(comparison).not.toBeVisible();

  // A second pick from the stored token replaces it again and keeps the original link.
  const again = await choosePrintingFromMenu(page, tokenB);
  const resaved = savedVersion(page, deckId);
  await again
    .locator(`[data-printing-id="${tokenC}"]`)
    .getByRole("button", { name: /^Choose / })
    .click();
  expect((await resaved).ok()).toBe(true);
  expect((await versions(page, deckId)).tokens).toEqual([{ ...token(tokenC), replaces: tokenA }]);
  await page.reload();
  await toggle(page).click();
  await expect(tile(page, tokenC)).toBeVisible();
  await expect(tile(page, tokenA)).toHaveCount(0);
  await expect(tile(page, tokenB)).toHaveCount(0);
  await expect(tile(page, tokenC).getByText("Made by 1 card")).toBeVisible();

  // Escape closes the shared menu and restores focus to the token tile's own control.
  await choosePrintingFromMenu(page, tokenC);
  await page.keyboard.press("Escape");
  await expect(picker(page)).toHaveCount(0);
  await expect(tile(page, tokenC).getByRole("button", { name: "View Fixture Extra card details" })).toBeFocused();
});

test("a saved deck token changes printing from its expanded view @mobile", async ({ page }, testInfo) => {
  await stubTokenSurfaces(page);
  const { deckId } = await seedDeck(page, `Token expanded printing ${testInfo.project.name}`);
  await page.goto(`/#decks/${deckId}`);
  await toggle(page).click();
  await tile(page, tokenA).getByRole("button", { name: "View Fixture Extra card details" }).click();
  const expanded = page.getByRole("dialog", { name: "Fixture Extra" });
  await expect(expanded).toBeVisible();
  const printings = expanded.getByRole("region", { name: "Printings" });
  await expect(printings.getByRole("button", { name: "Test Fixture Set #T1" })).toHaveAttribute("aria-pressed", "true");

  await printings.getByRole("button", { name: "Test Fixture Set #T2" }).click();
  await expect(printings.getByRole("button", { name: "Test Fixture Set #T2" })).toHaveAttribute("aria-pressed", "true");
  expect((await versions(page, deckId)).revision).toBe(2);
  const saved = savedVersion(page, deckId);
  await expanded.getByRole("button", { name: "Use this printing" }).click();
  expect((await saved).ok()).toBe(true);
  // The view stays open on the printing the deck has now.
  await expect(printings.getByRole("button", { name: "Test Fixture Set #T2" })).toHaveAttribute("aria-pressed", "true");
  expect((await versions(page, deckId)).tokens).toEqual([{ ...storedToken, replaces: tokenA }]);
  expect((await versions(page, deckId)).revision).toBe(3);
  await expect(tile(page, tokenA)).toHaveCount(0);
});

test("Build mode offers both token printing entry points and its Save writes the draft token list @mobile", async ({
  page,
}, testInfo) => {
  await stubTokenSurfaces(page);
  const { deckId } = await seedDeck(page, `Build token printing ${testInfo.project.name}`);
  await page.goto(`/#decks/${deckId}`);
  const before = await versions(page, deckId);
  await page.getByRole("button", { name: "Build mode", exact: true }).click();
  const section = page.locator("#build-tokens-section");
  await expect(section).toBeVisible();

  // The token's expanded view offers the same printings in Build.
  await tile(page, tokenA).getByRole("button", { name: "View Fixture Extra card details" }).click();
  const expanded = page.getByRole("dialog", { name: "Fixture Extra" });
  await expect(
    expanded.getByRole("region", { name: "Printings" }).getByRole("button", { name: "Test Fixture Set #T2" }),
  ).toBeEnabled();
  await page.keyboard.press("Escape");
  await expect(expanded).toHaveCount(0);

  const dialog = await choosePrintingFromMenu(page, tokenA);
  await dialog
    .locator(`[data-printing-id="${tokenB}"]`)
    .getByRole("button", { name: /^Choose / })
    .click();
  await expect(dialog).toHaveCount(0);
  // The choice is a Build draft edit: nothing is written until Save.
  await page.waitForTimeout(1200);
  expect((await versions(page, deckId)).revision).toBe(before.revision);
  await expect(section.locator(`li.build-token[data-token-id="${tokenB}"]`)).toBeVisible();
  await expect(section.locator(`li.build-token[data-token-id="${tokenA}"]`)).toHaveCount(0);
  await expect(section.getByText("Made by 1 card")).toBeVisible();

  const saved = savedVersion(page, deckId);
  await page
    .getByRole("toolbar", { name: "Build controls" })
    .getByRole("button", { name: "Save", exact: true })
    .click();
  expect((await saved).ok()).toBe(true);
  await expect.poll(async () => (await versions(page, deckId)).tokens).toEqual([{ ...storedToken, replaces: tokenA }]);
  expect((await versions(page, deckId)).revision).toBe(before.revision + 1);
});

test("non-English token printings appear only after the other-languages setting @mobile", async ({
  page,
}, testInfo) => {
  await stubTokenSurfaces(page);
  const { deckId } = await seedDeck(page, `Token languages ${testInfo.project.name}`);
  await page.goto(`/#decks/${deckId}`);
  await toggle(page).click();

  const english = await choosePrintingFromMenu(page, tokenA);
  await expect(english.locator(`[data-printing-id="${tokenD}"]`)).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(picker(page)).toHaveCount(0);

  await page.evaluate(() => window.localStorage.setItem("mtg-tool.printing-languages.v1", "on"));
  const all = await choosePrintingFromMenu(page, tokenA, 4);
  await expect(all.locator(`[data-printing-id="${tokenD}"]`)).toBeVisible();
});

test("a token shows the deck-list hover preview in List and Columns views", async ({ page }, testInfo) => {
  await stubTokenSurfaces(page);
  const { deckId } = await seedDeck(page, `Token hover ${testInfo.project.name}`);
  await page.goto(`/#decks/${deckId}`);
  await toggle(page).click();
  const preview = page.locator(".deck-list-preview");
  const previewImage = preview.locator(".deck-list-preview-card img");

  await tile(page, tokenA).hover();
  await expect(preview.locator(".deck-list-preview-title strong")).toHaveText("Fixture Extra");
  await expect(previewImage).toHaveAttribute("src", `/api/images/${tokenA}/-1/normal`);

  // Keyboard focus shows the same preview where cards do.
  await tile(page, tokenA).getByRole("button", { name: "View Fixture Extra card details" }).focus();
  await expect(previewImage).toHaveAttribute("src", `/api/images/${tokenA}/-1/normal`);

  await page.getByRole("button", { name: "Columns", exact: true }).click();
  await tile(page, tokenA).hover();
  await expect(preview.locator(".deck-list-preview-title strong")).toHaveText("Fixture Extra");
  await expect(previewImage).toHaveAttribute("src", `/api/images/${tokenA}/-1/normal`);
});
