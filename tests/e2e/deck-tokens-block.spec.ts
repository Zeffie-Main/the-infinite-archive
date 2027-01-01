import { randomUUID } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { seedDeck } from "./build-seed.js";

const creators = [
  { oracleId: "40000000-0000-4000-8000-000000000001", name: "Fixture Art 01" },
  { oracleId: "40000000-0000-4000-8000-000000000002", name: "Fixture Art 02" },
];
const treasure = (made: number) => ({
  relatedScryfallId: "50000000-0000-4000-8000-000000000001",
  name: "Treasure",
  typeLine: "Token Artifact — Treasure",
  creators: creators.slice(0, made),
});
const imageToken = (id: string, name: string) => ({
  relatedScryfallId: id,
  name,
  typeLine: "Token Artifact Creature — Thopter",
  image: { printingId: id, faceIndex: 0 },
  creators: creators.slice(0, 1),
});

/** A valid expanded-card payload for a token printing, so the real card-details surface opens. */
async function stubTokenDetails(page: Page, names: Readonly<Record<string, string>>) {
  const unknown = { state: "unknown", reason: "not-in-source" };
  await page.route("**/api/cards/printings?*", async (route) => {
    const printingId = new URL(route.request().url()).searchParams.get("printingId") ?? "";
    const name = names[printingId];
    if (!name) return route.continue();
    await route.fulfill({
      json: {
        state: "resolved",
        card: { canonicalName: name, resolvedPrintingId: printingId },
        filters: {
          comparison: { currency: "USD", provider: "fixture", basis: "fixture", condition: null },
          asOf: "2026-02-01T00:00:00.000Z",
        },
        variants: [
          {
            printingId,
            canonicalName: name,
            printedName: name,
            setCode: "TST",
            setName: "Test Set",
            collectorNumber: "001",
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
                faceIndex: 0,
                status: "highres_scan",
                smallUri: { state: "known", value: `https://example.test/${printingId}/small.jpg` },
                normalUri: { state: "known", value: `https://example.test/${printingId}/normal.jpg` },
              },
            ],
            textFaces: [
              {
                faceIndex: 0,
                oracleText: { state: "known", value: `${name} token text.` },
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
}

async function open(page: Page, title: string, cardCount = 1) {
  const { deckId } = await seedDeck(page, title, cardCount);
  await page.goto(`/#decks/${deckId}`);
  return deckId;
}
const toggle = (page: Page) => page.getByRole("button", { name: /^Tokens and extras \(/ });
const versions = async (page: Page, deckId: string) =>
  (await (await page.request.get(`/api/decks/${deckId}`)).json()).document.version;

/** The fixture catalog has 13 unique printing pairs, so a long deck repeats one card. */
async function openLong(page: Page, title: string, cardCount: number) {
  const { deckId } = await seedDeck(page, title);
  const health = await (await page.request.get("/api/health")).json();
  const loaded = await (await page.request.get(`/api/decks/${deckId}`)).json();
  const saved = await page.request.post(`/api/decks/${deckId}/versions`, {
    headers: { Origin: "http://127.0.0.1:4311", "x-mtg-tool-write-token": health.writeToken },
    data: {
      expectedActiveVersionId: loaded.document.version.versionId,
      expectedCatalogReview: loaded.catalogReview,
      document: {
        ...loaded.document,
        version: {
          ...loaded.document.version,
          entries: Array.from({ length: cardCount }, () => ({
            ...loaded.document.version.entries[0],
            entryId: randomUUID(),
          })),
        },
      },
    },
  });
  expect(saved.ok(), await saved.text()).toBe(true);
  await page.goto(`/#decks/${deckId}`);
  return deckId;
}

test("Treasure shows in every card view with its made-by count, collapsed by default @mobile", async ({
  page,
}, testInfo) => {
  await page.route("**/api/cards/deck-tokens*", (route) => route.fulfill({ json: { tokens: [treasure(2)] } }));
  const deckId = await open(page, `Tokens block ${testInfo.project.name}`);
  const before = await versions(page, deckId);
  await expect(toggle(page)).toHaveText("Tokens and extras (1)");
  await expect(toggle(page)).toHaveClass(/secondary-button/);
  await expect(toggle(page)).toHaveAttribute("aria-expanded", "false");
  await expect(page.getByText("Treasure")).toHaveCount(0);
  await toggle(page).focus();
  await page.keyboard.press("Enter");
  await expect(toggle(page)).toHaveAttribute("aria-expanded", "true");
  for (const view of ["List", "Columns", "Stacks"]) {
    await page.getByRole("button", { name: view, exact: true }).click();
    const block = page.locator(".deck-tokens-block");
    await expect(block.locator(".build-tokens-grid")).toBeVisible();
    await expect(block.getByRole("heading", { name: "Tokens", level: 3 })).toBeVisible();
    await expect(block.getByText("Treasure").first()).toBeVisible();
    await expect(block.getByText("Made by 2 cards")).toBeVisible();
  }
  expect(
    (await new AxeBuilder({ page }).include(".deck-tokens-block").analyze()).violations.filter(
      ({ impact }) => impact === "serious" || impact === "critical",
    ),
  ).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await toggle(page).focus();
  await page.keyboard.press("Space");
  await expect(toggle(page)).toHaveAttribute("aria-expanded", "false");
  expect(await versions(page, deckId)).toEqual(before);
});

test("an image token opens its own card, walks the visible tokens, and Escape restores focus @mobile", async ({
  page,
}, testInfo) => {
  const thopter = imageToken("50000000-0000-4000-8000-000000000011", "Thopter");
  const servo = imageToken("50000000-0000-4000-8000-000000000012", "Servo");
  const clue = {
    relatedScryfallId: "50000000-0000-4000-8000-000000000013",
    name: "Clue",
    typeLine: "Token Artifact — Clue",
    creators: creators.slice(0, 1),
  };
  await page.route("**/api/cards/deck-tokens*", (route) => route.fulfill({ json: { tokens: [thopter, servo, clue] } }));
  await stubTokenDetails(page, { [thopter.image.printingId]: "Thopter", [servo.image.printingId]: "Servo" });
  await page.route("**/api/images/**", (route) =>
    route.fulfill({
      status: 200,
      contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="420"><rect width="300" height="420" fill="#244236"/></svg>',
    }),
  );
  await open(page, `Tokens open ${testInfo.project.name}`);
  await toggle(page).click();
  const thopterButton = page.getByRole("button", { name: "View Thopter card details" });
  await expect(thopterButton).toBeVisible();
  await thopterButton.focus();
  await expect(page.locator('img[alt="Thopter token preview"]')).toHaveAttribute(
    "src",
    `/api/images/${thopter.image.printingId}/0/normal`,
  );
  await expect(page.locator(".build-token").filter({ hasText: "Clue" }).getByRole("button")).toHaveCount(0);

  await thopterButton.click();
  const thopterDialog = page.getByRole("dialog", { name: "Thopter" });
  await expect(thopterDialog).toBeVisible();
  await expect(thopterDialog.locator(".card-view-art img")).toHaveAttribute(
    "src",
    `/api/images/${thopter.image.printingId}/0/normal`,
  );
  await thopterDialog.getByRole("button", { name: "Next card" }).click();
  const servoDialog = page.getByRole("dialog", { name: "Servo" });
  await expect(servoDialog).toBeVisible();
  await expect(servoDialog.locator(".card-view-art img")).toHaveAttribute(
    "src",
    `/api/images/${servo.image.printingId}/0/normal`,
  );
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(thopterButton).toBeFocused();

  await thopterButton.focus();
  await page.keyboard.press("Space");
  await expect(page.getByRole("dialog", { name: "Thopter" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(thopterButton).toBeFocused();
});

test("a token whose card details fail shows the existing error state, never a blank card @mobile", async ({
  page,
}, testInfo) => {
  const thopter = imageToken("50000000-0000-4000-8000-000000000014", "Thopter");
  await page.route("**/api/cards/deck-tokens*", (route) => route.fulfill({ json: { tokens: [thopter] } }));
  await page.route("**/api/cards/printings?*", (route) =>
    route.fulfill({ status: 503, json: { error: "Catalog unavailable" } }),
  );
  await page.route("**/api/images/**", (route) =>
    route.fulfill({
      status: 200,
      contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="420"><rect width="300" height="420" fill="#244236"/></svg>',
    }),
  );
  await open(page, `Tokens error ${testInfo.project.name}`);
  await toggle(page).click();
  const thopterButton = page.getByRole("button", { name: "View Thopter card details" });
  await thopterButton.click();
  await expect(page.getByRole("dialog", { name: "Card is unavailable" })).toBeVisible();
  await expect(page.getByRole("alert")).toContainText("This card could not be opened.");
  await expect(page.getByRole("alert").getByRole("button", { name: "Retry" })).toBeVisible();
  await expect(page.locator(".card-view-art img")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(thopterButton).toBeFocused();
});

test("reloading a token card URL keeps the token preview without deck-card editing @mobile", async ({
  page,
}, testInfo) => {
  const thopter = imageToken("50000000-0000-4000-8000-000000000015", "Thopter");
  await page.route("**/api/cards/deck-tokens*", (route) => route.fulfill({ json: { tokens: [thopter] } }));
  await stubTokenDetails(page, { [thopter.image.printingId]: "Thopter" });
  await page.route("**/api/images/**", (route) =>
    route.fulfill({
      status: 200,
      contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="420"><rect width="300" height="420" fill="#244236"/></svg>',
    }),
  );
  await open(page, `Tokens reload ${testInfo.project.name}`);
  await toggle(page).click();
  await page.getByRole("button", { name: "View Thopter card details" }).click();
  await expect(page.getByRole("dialog", { name: "Thopter" })).toBeVisible();

  await page.reload();
  const dialog = page.getByRole("dialog", { name: "Thopter" });
  await expect(dialog).toBeVisible();
  await expect(dialog.locator(".card-view-art img")).toHaveAttribute(
    "src",
    `/api/images/${thopter.image.printingId}/0/normal`,
  );
  await expect(dialog.getByRole("group", { name: "Deck card editing" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("a deck whose cards make nothing shows no block @mobile", async ({ page }, testInfo) => {
  await page.route("**/api/cards/deck-tokens*", (route) => route.fulfill({ json: { tokens: [] } }));
  await open(page, `Tokens none ${testInfo.project.name}`);
  await page.waitForResponse("**/api/cards/deck-tokens*");
  await expect(page.locator(".deck-tokens-block")).toHaveCount(0);
});

test("a failed read says so and leaves the card list alone @mobile", async ({ page }, testInfo) => {
  await page.route("**/api/cards/deck-tokens*", (route) => route.fulfill({ status: 503, json: { error: "down" } }));
  await open(page, `Tokens failed ${testInfo.project.name}`);
  await expect(page.getByText("Could not load tokens and extras")).toBeVisible();
  await expect(page.locator(".deck-entry-row").filter({ hasText: "Fixture Art 01" })).toBeVisible();
});

test("removing a card updates the block without a reload", async ({ page }, testInfo) => {
  await page.route("**/api/cards/deck-tokens*", (route) =>
    route.fulfill({
      json: { tokens: route.request().url().includes("0002") ? [treasure(1)] : [] },
    }),
  );
  await open(page, `Tokens edit ${testInfo.project.name}`, 2);
  await expect(toggle(page)).toHaveText("Tokens and extras (1)");
  const row = page.locator(".deck-entry-row").filter({ hasText: "Fixture Art 02" });
  await row.hover();
  await row.getByRole("button", { name: "Decrease Fixture Art 02 quantity and remove it from the deck" }).click();
  await expect(page.locator(".deck-tokens-block")).toHaveCount(0);
});

test("the preview rail stays pinned at the bottom of a long deck at 1920x1080", async ({ page }, testInfo) => {
  const many = Array.from({ length: 20 }, (_, index) => ({
    ...treasure(1),
    relatedScryfallId: `50000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
    name: `Treasure ${index + 1}`,
  }));
  await page.route("**/api/cards/deck-tokens*", (route) => route.fulfill({ json: { tokens: many } }));
  await page.setViewportSize({ width: 1920, height: 1080 });
  // The expanded tokens block lies below the boards; without it in the grid row
  // the sticky range ends early and the preview is pushed up on the last screen.
  await openLong(page, `Tokens long ${testInfo.project.name}`, 40);
  await expect(toggle(page)).toHaveText("Tokens and extras (20)");
  await toggle(page).click();
  await expect(toggle(page)).toHaveAttribute("aria-expanded", "true");
  const rail = page.locator(".deck-list-preview-anchor");
  const scrollTo = (top: number) =>
    page.evaluate((value) => {
      window.scrollTo({ top: value, behavior: "instant" });
      return window.scrollY;
    }, top);
  const bottom = await scrollTo(await page.evaluate(() => document.documentElement.scrollHeight));
  const viewportHeight = await page.evaluate(() => window.innerHeight);
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(bottom);
  const atBottom = (await rail.boundingBox())!;
  const earlier = await scrollTo(bottom - viewportHeight);
  expect(earlier).toBeGreaterThan(0);
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(earlier);
  const oneScreenEarlier = (await rail.boundingBox())!;
  expect(Math.abs(atBottom.y - oneScreenEarlier.y)).toBeLessThanOrEqual(1);
});
