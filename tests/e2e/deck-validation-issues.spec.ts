import { randomUUID } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";

const origin = "http://127.0.0.1:4311";

function oracleId(index: number): string {
  return `40000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
}

async function seedDeckWithCommanders(page: Page, title: string) {
  const health = await (await page.request.get("/api/health")).json();
  const headers = { Origin: origin, "x-mtg-tool-write-token": health.writeToken };
  const created = await page.request.post("/api/decks", { headers, data: { title } });
  expect(created.ok(), await created.text()).toBe(true);
  const { document, catalogReview } = await created.json();
  // Four authored entries reach 100 playable cards; each Oracle identity is used once so a sentence names one card.
  const entries = [
    { name: "Fixture Card 001", board: "commander", quantity: 1 },
    { name: "Fixture Card 002", board: "commander", quantity: 1 },
    { name: "Fixture Card 003", board: "mainboard", quantity: 49 },
    { name: "Fixture Card 004", board: "mainboard", quantity: 49 },
  ].map((entry, index) => ({
    entryId: randomUUID(),
    ...entry,
    identity: { state: "known", oracleId: oracleId(index + 1) },
    printing: { state: "unlocked" },
  }));
  const saved = await page.request.post(`/api/decks/${document.deckId}/versions`, {
    headers,
    data: {
      expectedActiveVersionId: document.version.versionId,
      expectedCatalogReview: catalogReview,
      document: { ...document, version: { ...document.version, entries } },
    },
  });
  expect(saved.ok(), await saved.text()).toBe(true);
  return document.deckId as string;
}

async function axeViolations(page: Page) {
  return (await new AxeBuilder({ page }).include(".deck-validation-summary").analyze()).violations;
}

test("invalid deck shows one issue plus Show 2 more and expands every issue @mobile", async ({ page }, testInfo) => {
  const deckId = await seedDeckWithCommanders(page, `Issues list ${testInfo.project.name} ${Date.now().toString(36)}`);
  await page.route(`**/api/decks/${deckId}`, async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    const versionId = body.document.version.versionId;
    return route.fulfill({
      response,
      json: {
        ...body,
        document: {
          ...body.document,
          checks: {
            ...body.document.checks,
            validation: {
              state: "evaluated",
              deckId,
              deckVersionId: versionId,
              deckRevision: 1,
              result: {
                schemaVersion: 1,
                state: "invalid",
                format: "commander-paper-multiplayer",
                playableQuantity: 100,
                requiredPlayableQuantity: 100,
                issues: ["commander-shape", "duplicate-name", "off-color"],
                issueOracleIds: { "duplicate-name": [oracleId(3)], "off-color": [oracleId(4)] },
              },
            },
          },
        },
      },
    });
  });
  await page.goto(`/#decks/${deckId}`);
  const summary = page.getByRole("region", { name: "Deck validation summary" });
  await expect(summary.locator(".deck-validation-state--invalid")).toHaveText("Not legal · 3 issues");
  const block = summary.locator(".deck-issues");
  const lines = block.locator(".deck-issues-list li");
  await expect(block.locator(".deck-issues-label")).toHaveText("Issues 3");
  await expect(lines).toHaveText(["Fixture Card 001 and Fixture Card 002 cannot lead the deck together."]);
  const toggle = block.locator(".deck-issues-toggle");
  await expect(toggle).toHaveText("Show 2 more");
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  const status = summary.locator(".deck-validation-state-trigger");
  await expect(status).toHaveAttribute("aria-expanded", "false");
  await expect(status).toHaveAttribute("aria-controls", (await block.locator(".deck-issues-list").getAttribute("id"))!);

  const lineHeight = await summary
    .locator(".deck-validation-line")
    .evaluate((line) => line.getBoundingClientRect().height);
  const barGap = () =>
    page.evaluate(() => {
      const summaryBox = document.querySelector(".deck-validation-summary")!.getBoundingClientRect();
      const barBox = document.querySelector(".deck-construction-controls")!.getBoundingClientRect();
      return barBox.top - summaryBox.bottom;
    });
  const restingGap = await barGap();

  await toggle.click();
  await expect(lines).toHaveText([
    "Fixture Card 001 and Fixture Card 002 cannot lead the deck together.",
    "Fixture Card 003 has more copies than this deck allows.",
    "Fixture Card 004 is outside the Commander's color identity.",
  ]);
  await expect(toggle).toHaveText("Show less");
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(status).toHaveAttribute("aria-expanded", "true");
  expect(
    Math.abs(
      (await summary.locator(".deck-validation-line").evaluate((line) => line.getBoundingClientRect().height)) -
        lineHeight,
    ),
  ).toBeLessThanOrEqual(1);
  expect(Math.abs((await barGap()) - restingGap)).toBeLessThanOrEqual(1);

  await toggle.click();
  await expect(lines).toHaveCount(1);
  await expect(toggle).toHaveText("Show 2 more");
  await status.click();
  await expect(lines).toHaveCount(3);
  await expect(lines.nth(2)).toHaveText("Fixture Card 004 is outside the Commander's color identity.");

  for (const width of testInfo.project.name === "chromium-mobile" ? [390] : [768, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(lines).toHaveCount(3);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
    expect(await axeViolations(page), `${width}px`).toEqual([]);
  }
});

test("invalid deck with one issue has no toggle, and a valid deck has no block @mobile", async ({ page }, testInfo) => {
  const deckId = await seedDeckWithCommanders(page, `One issue ${testInfo.project.name} ${Date.now().toString(36)}`);
  let state: "invalid" | "valid" = "invalid";
  let issues: string[] = ["duplicate-name"];
  await page.route(`**/api/decks/${deckId}`, async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    const versionId = body.document.version.versionId;
    return route.fulfill({
      response,
      json: {
        ...body,
        document: {
          ...body.document,
          checks: {
            ...body.document.checks,
            validation: {
              state: "evaluated",
              deckId,
              deckVersionId: versionId,
              deckRevision: 1,
              result: {
                schemaVersion: 1,
                state,
                format: "commander-paper-multiplayer",
                playableQuantity: 100,
                requiredPlayableQuantity: 100,
                issues,
                ...(issues.length ? { issueOracleIds: { "duplicate-name": [oracleId(3)] } } : {}),
              },
            },
          },
        },
      },
    });
  });
  await page.goto(`/#decks/${deckId}`);
  const summary = page.getByRole("region", { name: "Deck validation summary" });
  await expect(summary.locator(".deck-validation-state--invalid")).toHaveText("Not legal · 1 issue");
  const block = summary.locator(".deck-issues");
  await expect(block.locator(".deck-issues-label")).toHaveText("Issues 1");
  await expect(block.locator(".deck-issues-list li")).toHaveText([
    "Fixture Card 003 has more copies than this deck allows.",
  ]);
  await expect(block.locator(".deck-issues-toggle")).toHaveCount(0);
  await expect(summary.locator(".deck-validation-state-trigger")).toHaveCount(0);
  expect(await axeViolations(page)).toEqual([]);

  state = "valid";
  issues = [];
  await page.reload();
  await expect(summary.locator(".deck-validation-state--valid")).toHaveText("Legal");
  await expect(summary.locator(".deck-issues")).toHaveCount(0);
  expect(await axeViolations(page)).toEqual([]);
});
