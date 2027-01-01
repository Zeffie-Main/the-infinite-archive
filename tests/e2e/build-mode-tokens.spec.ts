import { expect, type Page, test } from "@playwright/test";
import { seedDeck } from "./build-seed.js";

const creator = { oracleId: "40000000-0000-4000-8000-000000000001", name: "Fixture Art 01" };
const tokens = [
  {
    relatedScryfallId: "50000000-0000-4000-8000-000000000001",
    name: "Treasure",
    typeLine: "Token Artifact — Treasure",
    creators: [creator],
  },
  {
    relatedScryfallId: "50000000-0000-4000-8000-000000000002",
    name: "Monarch Emblem",
    typeLine: "Emblem — Monarch",
    creators: [creator],
  },
];
const imageToken = (id: string, name: string) => ({
  relatedScryfallId: id,
  name,
  typeLine: "Token Artifact Creature — Thopter",
  image: { printingId: id, faceIndex: 0 },
  creators: [creator],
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

async function openBuild(page: Page, title: string, cardCount: number) {
  const { deckId } = await seedDeck(page, title, cardCount);
  await page.goto(`/#decks/${deckId}`);
  await page.getByRole("button", { name: "Build mode", exact: true }).click();
  return page.locator("#build-tokens-section");
}

test("Tokens and extras sits below the Stats section and lists what the deck's cards create @mobile", async ({
  page,
}, testInfo) => {
  await page.route("**/api/cards/deck-tokens*", (route) => route.fulfill({ json: { tokens } }));
  const section = await openBuild(page, `Tokens ${testInfo.project.name}`, 1);
  await expect(section.getByRole("heading", { name: "Tokens and extras", level: 2 })).toBeVisible();
  await expect(section.getByRole("heading", { name: "Tokens", level: 3 })).toBeVisible();
  await expect(section.getByRole("heading", { name: "Extras", level: 3 })).toBeVisible();
  await expect(section.locator(".build-tokens-grid")).toHaveCount(2);
  await expect(section.locator(".build-token")).toHaveCount(2);
  // An unresolved relation has no image, only its name and type line.
  await expect(section.locator(".build-token-placeholder")).toHaveText(["Treasure", "Monarch Emblem"]);
  await section.getByText("Made by 1 card").first().click();
  await expect(section.getByText("Fixture Art 01").first()).toBeVisible();

  const statsBottom = await page
    .locator("#build-stats-section")
    .evaluate((el) => el.getBoundingClientRect().bottom + window.scrollY);
  const sectionTop = await section.evaluate((el) => el.getBoundingClientRect().top + window.scrollY);
  expect(sectionTop).toBeGreaterThanOrEqual(statsBottom);
  // Nothing spills sideways at phone width.
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test("a Build token opens its own card, walks the tokens, and keyboard Escape restores focus @mobile", async ({
  page,
}, testInfo) => {
  const thopter = imageToken("50000000-0000-4000-8000-000000000011", "Thopter");
  const servo = imageToken("50000000-0000-4000-8000-000000000012", "Servo");
  const clue = {
    relatedScryfallId: "50000000-0000-4000-8000-000000000013",
    name: "Clue",
    typeLine: "Token Artifact — Clue",
    creators: [creator],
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
  const imageRequests: string[] = [];
  page.on("request", (request) => {
    if (request.url().includes(`/api/images/${thopter.image.printingId}/`)) imageRequests.push(request.url());
  });
  const section = await openBuild(page, `Tokens open ${testInfo.project.name}`, 1);
  const thopterButton = section.getByRole("button", { name: "View Thopter card details" });
  await expect(thopterButton).toBeVisible();
  await expect(section.locator(".build-token").filter({ hasText: "Clue" }).getByRole("button")).toHaveCount(0);

  await thopterButton.click();
  const thopterDialog = page.getByRole("dialog", { name: "Thopter" });
  await expect(thopterDialog).toBeVisible();
  await expect(thopterDialog.locator(".card-view-art img")).toHaveAttribute(
    "src",
    `/api/images/${thopter.image.printingId}/0/normal`,
  );
  expect(imageRequests.some((url) => url.endsWith("/normal"))).toBe(true);
  await thopterDialog.getByRole("button", { name: "Next card" }).click();
  await expect(page.getByRole("dialog", { name: "Servo" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(thopterButton).toBeFocused();

  await thopterButton.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("dialog", { name: "Thopter" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(thopterButton).toBeFocused();
});

test("an empty deck shows the empty state and a failed read leaves Build working @mobile", async ({
  page,
}, testInfo) => {
  const empty = await openBuild(page, `Tokens empty ${testInfo.project.name}`, 0);
  await expect(empty.getByText(/No cards yet/)).toBeVisible();

  await page.route("**/api/cards/deck-tokens*", (route) => route.fulfill({ status: 503, json: { error: "down" } }));
  const failed = await openBuild(page, `Tokens failed ${testInfo.project.name}`, 1);
  await expect(failed.getByText("Could not load tokens and extras")).toBeVisible();
  await expect(page.locator("#build-stats-section")).toBeVisible();
});
