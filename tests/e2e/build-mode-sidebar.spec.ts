import { randomUUID } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { saveBuildDraft } from "./deck-actions-helpers.js";
import type { DeckEntryCatalogFactsResponse } from "../../packages/shared/src/index.js";

async function seedStatsDeck(page: Page) {
  const health = await (await page.request.get("/api/health")).json();
  const headers = { Origin: "http://127.0.0.1:4311", "x-mtg-tool-write-token": health.writeToken };
  const created = await page.request.post("/api/decks", {
    headers,
    data: { title: `Builder stats ${randomUUID()}` },
  });
  expect(created.ok(), await created.text()).toBe(true);
  const { document, catalogReview } = await created.json();
  const saved = await page.request.post(`/api/decks/${document.deckId}/versions`, {
    headers,
    data: {
      expectedActiveVersionId: document.version.versionId,
      expectedCatalogReview: catalogReview,
      document: {
        ...document,
        version: {
          ...document.version,
          entries: ["mainboard", "maybeboard", "considering"].map((board) => ({
            entryId: randomUUID(),
            board,
            name: "Fixture Art 01",
            quantity: 2,
            identity: { state: "known", oracleId: "40000000-0000-4000-8000-000000000001" },
            printing: {
              state: "printing",
              printingId: "30000000-0000-4000-8000-000000000001",
              finish: { state: "exact", value: "nonfoil" },
            },
          })),
        },
      },
    },
  });
  expect(saved.ok(), await saved.text()).toBe(true);
  return document.deckId as string;
}

async function seedEmptyDeck(page: Page) {
  const health = await (await page.request.get("/api/health")).json();
  const created = await page.request.post("/api/decks", {
    headers: { Origin: "http://127.0.0.1:4311", "x-mtg-tool-write-token": health.writeToken },
    data: { title: `Builder empty ${randomUUID()}` },
  });
  expect(created.ok(), await created.text()).toBe(true);
  return (await created.json()).document.deckId as string;
}

const factsRoute = "**/api/decks/*/versions/*/facts";
const buildToggle = (page: Page) => page.getByRole("button", { name: "Build mode", exact: true });
const stats = (page: Page) => page.getByRole("region", { name: "Stats", exact: true });
const statsTab = (page: Page) => page.getByRole("tab", { name: "Stats", exact: true });
async function axeViolations(page: Page) {
  // Fades (the tab deck name) are mid-transition when axe samples them; reduced motion turns transitions off (styles.css).
  await page.emulateMedia({ reducedMotion: "reduce" });
  for (const selector of [".build-tabs-deck-name", ".build-tabs-details", ".deck-bar-summary"]) {
    const faded = page.locator(selector);
    if (!(await faded.count())) continue;
    await expect.poll(() => faded.evaluate((element) => getComputedStyle(element).opacity)).toMatch(/^(0|1)$/);
  }
  await page.evaluate(() =>
    Promise.all(document.getAnimations().map((animation) => animation.finished.catch(() => undefined))),
  );
  return (await new AxeBuilder({ page }).analyze()).violations;
}
/**
 * The page smooth-scrolls tab and focus jumps, and a card menu closes as soon as
 * the page moves (it would otherwise sit at a stale position). Wait for the
 * scroll position to hold still before opening that menu.
 */
const settleScroll = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        let last = window.scrollY;
        let stable = 0;
        const tick = () => {
          if (window.scrollY === last) stable += 1;
          else {
            last = window.scrollY;
            stable = 0;
          }
          if (stable >= 3) resolve();
          else requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      }),
  );

test("build-mode canvas fills the available width and Stats updates after an edit @mobile", async ({
  page,
}, testInfo) => {
  const mobile = testInfo.project.name === "chromium-mobile";
  if (!mobile) await page.setViewportSize({ width: 1920, height: 1080 });
  const deckId = await seedStatsDeck(page);
  await page.route(factsRoute, async (route) => {
    const response = await route.fetch();
    const body: DeckEntryCatalogFactsResponse = await response.json();
    // The authored art fixture has no mana value. Supply one known bucket for parity.
    body.facts = body.facts.map((fact) => ({ ...fact, manaValue: { state: "known", value: 2 } }));
    await route.fulfill({ response, json: body });
  });
  await page.goto(`/#decks/${deckId}`);
  await page.getByRole("button", { name: "Deck stats", exact: true }).click();
  const plain = page.locator(".deck-stats-pinned");
  const rowTitles = (count: number) => [
    `${count} nonland cards at mana value 2`,
    `${count} green cards`,
    `${count} Creature cards`,
  ];
  for (const title of rowTitles(2)) await expect(plain.getByTitle(title, { exact: true })).toBeVisible();
  const plainRows = await Promise.all(
    rowTitles(2).map((title) => plain.getByTitle(title, { exact: true }).textContent()),
  );
  await page.getByRole("button", { name: "Deck stats", exact: true }).click();
  await buildToggle(page).click();
  await expect(page.getByRole("complementary", { name: "Build stats" })).toHaveCount(0);

  if (!mobile) {
    const canvas = (await page.locator(".build-slot--canvas").boundingBox())!;
    const cards = (await page.getByRole("region", { name: "Cards", exact: true }).boundingBox())!;
    expect(canvas.x).toBeCloseTo(cards.x, 0);
    expect(canvas.width).toBeCloseTo(cards.width, 0);
    console.log(`1920×1080: canvas ${canvas.width}px, Cards region ${cards.width}px`);
    // A small card block stays centered in the full-width canvas.
    const blocks = await page.locator(".build-groups > *").evaluateAll((nodes) =>
      nodes.map((node) => {
        const { left, right } = node.getBoundingClientRect();
        return { left, right };
      }),
    );
    const left = Math.min(...blocks.map((block) => block.left)) - canvas.x;
    const right = canvas.x + canvas.width - Math.max(...blocks.map((block) => block.right));
    expect(Math.abs(left - right)).toBeLessThanOrEqual(1);
  }

  await statsTab(page).press("Enter");
  await expect(stats(page)).toBeFocused();
  await expect(stats(page).getByRole("heading", { name: "Mana curve" })).toBeVisible();
  for (const [index, title] of rowTitles(2).entries()) {
    await expect(stats(page).getByTitle(title, { exact: true })).toHaveText(plainRows[index]!);
  }
  await page.getByRole("tab", { name: "Cards", exact: true }).click();
  const card = page
    .getByRole("region", { name: "Mainboard" })
    .getByRole("button", { name: /View Fixture Art 01 card details, quantity/ })
    .first();
  await card.focus();
  await settleScroll(page);
  await card.press("Shift+F10");
  await page.getByRole("menuitem", { name: "+ Quantity", exact: true }).click();
  await saveBuildDraft(page);
  for (const title of rowTitles(3)) await expect(stats(page).getByTitle(title, { exact: true })).toBeVisible();
  await expect(stats(page).getByRole("region", { name: "Summary" })).toContainText("3 cards");
  if (mobile) {
    await expect(page.locator(".deck-validation-summary .deck-validation-line")).toHaveAttribute("data-stale", "false");
  }
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await expect(page.getByRole("complementary", { name: "Build stats" })).toHaveCount(0);
    await expect(page.locator(".deck-validation-summary .deck-validation-line")).toHaveAttribute("data-stale", "false");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    expect(await axeViolations(page)).toEqual([]);
  }
});

test("build-mode Stats shows an empty deck state @mobile", async ({ page }, testInfo) => {
  if (testInfo.project.name !== "chromium-mobile") await page.setViewportSize({ width: 1280, height: 800 });
  const deckId = await seedEmptyDeck(page);
  await page.goto(`/#decks/${deckId}`);
  await buildToggle(page).click();
  await statsTab(page).click();
  await expect(stats(page)).toBeFocused();
  await expect(stats(page)).toContainText("No cards yet. Stats show as you add cards.");
  await expect(stats(page).getByRole("heading")).toHaveText(["Stats"]);
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await expect(page.locator(".deck-validation-summary .deck-validation-line")).toHaveAttribute("data-stale", "false");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    expect(await axeViolations(page)).toEqual([]);
  }
});

test("build-mode Stats stays reachable when catalog facts are delayed and fail @mobile", async ({ page }) => {
  const deckId = await seedStatsDeck(page);
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(factsRoute, async (route) => {
    await pending;
    await route.fulfill({ status: 500, json: { error: "Fixture facts failure" } });
  });
  await page.goto(`/#decks/${deckId}`);
  await buildToggle(page).click();
  const status = stats(page).locator(".build-stats-status");
  try {
    await statsTab(page).click();
    await expect(stats(page)).toBeFocused();
    await expect(status).toContainText("Updating catalog facts");
    await expect(status).not.toContainText(/unknown|missing catalog facts/i);
  } finally {
    release();
  }
  await expect(status).toContainText("Could not load card facts.");
  await expect(status).not.toContainText(/unknown|unavailable|missing catalog facts/i);
  await expect(stats(page).getByRole("heading", { name: "Mana curve" })).toHaveCount(0);
});
