import { mkdir } from "node:fs/promises";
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
        options: [printing(tokenA, "ja"), printing(tokenB), printing(tokenC), printing(tokenD)],
      },
    }),
  );
  await page.route("**/api/cards/printings?*", async (route) => {
    const printingId = new URL(route.request().url()).searchParams.get("printingId") ?? "";
    const lang = printingId === tokenA ? "ja" : "en";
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
            language: lang,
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
  await page.route("**/api/images/**", (route) =>
    route.fulfill({
      status: 200,
      contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="420"><rect width="300" height="420" fill="#244236"/></svg>',
    }),
  );
}

const toggle = (page: Page) => page.getByRole("button", { name: /^Tokens and extras \(/ });
const tile = (page: Page, id: string) => page.locator(`li.build-token[data-token-id="${id}"]`);
const picker = (page: Page) => page.getByRole("dialog", { name: "Choose a printing for Fixture Extra" });
const savedVersion = (page: Page, deckId: string) =>
  page.waitForResponse(
    (response) =>
      response.request().method() === "POST" && new URL(response.url()).pathname === `/api/decks/${deckId}/versions`,
  );
const openCardView = (page: Page, id: string) =>
  tile(page, id).getByRole("button", { name: "View Fixture Extra card details" }).click();

async function saveTokens(page: Page, deckId: string, tokens: unknown[]) {
  const health = await (await page.request.get("/api/health")).json();
  const loaded = await (await page.request.get(`/api/decks/${deckId}`)).json();
  const saved = await page.request.post(`/api/decks/${deckId}/versions`, {
    headers: { Origin: "http://127.0.0.1:4311", "x-mtg-tool-write-token": health.writeToken },
    data: {
      expectedActiveVersionId: loaded.document.version.versionId,
      expectedCatalogReview: loaded.catalogReview,
      document: {
        ...loaded.document,
        version: { ...loaded.document.version, tokens },
      },
    },
  });
  expect(saved.ok(), await saved.text()).toBe(true);
}

test("the deck card view keeps the chosen Japanese printing and shows the English pick", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await stubTokenSurfaces(page);
  const { deckId } = await seedDeck(page, `Token stay deck ${testInfo.project.name}`);
  await page.goto(`/#decks/${deckId}`);
  await toggle(page).click();
  await openCardView(page, tokenA);
  const expanded = page.getByRole("dialog", { name: "Fixture Extra" });
  const printings = expanded.getByRole("region", { name: "Printings" });
  await expect(printings.getByRole("button", { name: "Test Fixture Set #T1, Japanese" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(printings.getByRole("button", { name: "Test Fixture Set #T1, Japanese" })).toBeVisible();
  await printings.getByRole("button", { name: "Test Fixture Set #T2" }).click();
  const saved = savedVersion(page, deckId);
  await expanded.getByRole("button", { name: "Use this printing" }).click();
  expect((await saved).ok()).toBe(true);
  await expect(printings.getByRole("button", { name: "Test Fixture Set #T1, Japanese" })).toBeVisible();
  await expect(printings.getByRole("button", { name: "Test Fixture Set #T2" })).toHaveAttribute("aria-pressed", "true");
  await expect(expanded.locator(".card-view-art img")).toHaveAttribute("src", `/api/images/${tokenB}/-1/normal`);
  await expect(printings.getByRole("button", { name: /^Test Fixture Set #/ })).toHaveCount(4);
  await mkdir(".local/qa", { recursive: true });
  await page.screenshot({ path: ".local/qa/token-printing-stays-b.png" });
});

test("the deck right-click printing picker shows the picked token printing", async ({ page }, testInfo) => {
  await stubTokenSurfaces(page);
  const { deckId } = await seedDeck(page, `Token stay picker ${testInfo.project.name}`);
  await page.goto(`/#decks/${deckId}`);
  await toggle(page).click();
  await tile(page, tokenA).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Change printing…" }).click();
  const dialog = picker(page);
  await expect(dialog).toBeVisible();
  const saved = savedVersion(page, deckId);
  await dialog
    .locator(`[data-printing-id="${tokenC}"]`)
    .getByRole("button", { name: /^Choose / })
    .click();
  expect((await saved).ok()).toBe(true);
  await expect(dialog).toHaveCount(0);
  await expect(tile(page, tokenC)).toBeVisible();
  await expect(tile(page, tokenC).locator("img")).toHaveAttribute("src", `/api/images/${tokenC}/-1/normal`);
  await expect(tile(page, tokenA)).toHaveCount(0);
});

test("Build mode keeps the chosen Japanese printing and shows the picked printing", async ({ page }, testInfo) => {
  await stubTokenSurfaces(page);
  const { deckId } = await seedDeck(page, `Token stay build ${testInfo.project.name}`);
  await page.goto(`/#decks/${deckId}`);
  await page.getByRole("button", { name: "Build mode", exact: true }).click();
  const section = page.locator("#build-tokens-section");
  await expect(section).toBeVisible();
  await section.getByRole("button", { name: "View Fixture Extra card details" }).click();
  const expanded = page.getByRole("dialog", { name: "Fixture Extra" });
  const printings = expanded.getByRole("region", { name: "Printings" });
  await expect(printings.getByRole("button", { name: "Test Fixture Set #T1, Japanese" })).toBeVisible();
  await printings.getByRole("button", { name: "Test Fixture Set #T2" }).click();
  await expanded.getByRole("button", { name: "Use this printing" }).click();
  await expect(printings.getByRole("button", { name: "Test Fixture Set #T1, Japanese" })).toBeVisible();
  await expect(printings.getByRole("button", { name: "Test Fixture Set #T2" })).toHaveAttribute("aria-pressed", "true");
  await expect(expanded.locator(".card-view-art img")).toHaveAttribute("src", `/api/images/${tokenB}/-1/normal`);
  await expect(section.locator(`li.build-token[data-token-id="${tokenB}"]`)).toBeVisible();
  await expect(section.locator(`li.build-token[data-token-id="${tokenB}"] img`)).toHaveAttribute(
    "src",
    `/api/images/${tokenB}/-1/normal`,
  );
});

test("Build mode right-click printing picker shows the picked token printing", async ({ page }, testInfo) => {
  await stubTokenSurfaces(page);
  const { deckId } = await seedDeck(page, `Token stay build picker ${testInfo.project.name}`);
  await page.goto(`/#decks/${deckId}`);
  await page.getByRole("button", { name: "Build mode", exact: true }).click();
  const section = page.locator("#build-tokens-section");
  await expect(section).toBeVisible();
  await section.locator(`li.build-token[data-token-id="${tokenA}"]`).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Change printing…" }).click();
  const dialog = picker(page);
  await expect(dialog).toBeVisible();
  await dialog
    .locator(`[data-printing-id="${tokenD}"]`)
    .getByRole("button", { name: /^Choose / })
    .click();
  await expect(dialog).toHaveCount(0);
  await expect(section.locator(`li.build-token[data-token-id="${tokenD}"]`)).toBeVisible();
  await expect(section.locator(`li.build-token[data-token-id="${tokenD}"] img`)).toHaveAttribute(
    "src",
    `/api/images/${tokenD}/-1/normal`,
  );
  await expect(section.locator(`li.build-token[data-token-id="${tokenA}"]`)).toHaveCount(0);
});

test("a saved token choice without a type line keeps its replaced printing and shows the pick", async ({
  page,
}, testInfo) => {
  await stubTokenSurfaces(page);
  const { deckId } = await seedDeck(page, `Token stay saved ${testInfo.project.name}`);
  await saveTokens(page, deckId, [
    {
      relatedScryfallId: tokenB,
      replaces: tokenA,
      name: "Fixture Extra",
      image: { printingId: tokenB, faceIndex: -1 },
    },
  ]);
  await page.goto(`/#decks/${deckId}`);
  await toggle(page).click();
  await expect(tile(page, tokenB)).toBeVisible();
  await expect(tile(page, tokenA)).toHaveCount(0);
  await openCardView(page, tokenB);
  const expanded = page.getByRole("dialog", { name: "Fixture Extra" });
  const printings = expanded.getByRole("region", { name: "Printings" });
  await expect(printings.getByRole("button", { name: "Test Fixture Set #T1, Japanese" })).toBeVisible();
  await expect(printings.getByRole("button", { name: "Test Fixture Set #T2" })).toHaveAttribute("aria-pressed", "true");
  await printings.getByRole("button", { name: "Test Fixture Set #T3" }).click();
  const saved = savedVersion(page, deckId);
  await expanded.getByRole("button", { name: "Use this printing" }).click();
  expect((await saved).ok()).toBe(true);
  await expect(printings.getByRole("button", { name: "Test Fixture Set #T1, Japanese" })).toBeVisible();
  await expect(printings.getByRole("button", { name: "Test Fixture Set #T3" })).toHaveAttribute("aria-pressed", "true");
  await expect(expanded.locator(".card-view-art img")).toHaveAttribute("src", `/api/images/${tokenC}/-1/normal`);
  await expect(printings.getByRole("button", { name: /^Test Fixture Set #/ })).toHaveCount(4);
});

test("a token tile opens from Recently viewed by Enter and returns focus on close", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.route("**/api/images/**", (route) =>
    route.fulfill({
      status: 200,
      contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="420"><rect width="300" height="420" fill="#244236"/></svg>',
    }),
  );
  await page.addInitScript(
    ({ printingId }) => {
      window.localStorage.setItem(
        "mtg-tool.recent-cards.v1",
        JSON.stringify([
          { printingId, name: "Fixture Extra", typeLine: "Token Creature — Fixture" },
          {
            oracleId: "10000000-0000-4000-8000-000000000001",
            printingId: "20000000-0000-4000-8000-000000000001",
            name: "Fixture Card",
          },
        ]),
      );
    },
    { printingId: tokenA },
  );
  await page.goto("/#home");
  const section = page.getByRole("region", { name: "Recently viewed" });
  const tokenTile = section.getByRole("button", { name: "Fixture Extra" });
  const cardTile = section.getByRole("link", { name: "Fixture Card" });
  await expect(tokenTile).toBeVisible();
  await expect(cardTile).toBeVisible();
  expect(await tokenTile.getAttribute("href")).toBeNull();
  const tokenBox = await tokenTile.boundingBox();
  const cardBox = await cardTile.boundingBox();
  expect(Math.abs(tokenBox!.width - cardBox!.width)).toBeLessThanOrEqual(1);
  expect(Math.abs(tokenBox!.height - cardBox!.height)).toBeLessThanOrEqual(1);
  await tokenTile.focus();
  await mkdir(".local/qa", { recursive: true });
  await page.screenshot({ path: ".local/qa/token-recently-viewed-c.png" });
  await page.keyboard.press("Enter");
  const expanded = page.getByRole("dialog", { name: "Fixture Extra" });
  await expect(expanded).toBeVisible();
  await expect(expanded.getByRole("button", { name: /Add to deck/ })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(expanded).toHaveCount(0);
  await expect(tokenTile).toBeFocused();
});
