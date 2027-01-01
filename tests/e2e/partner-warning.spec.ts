import { randomUUID } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { openEditableList } from "./deck-actions-helpers.js";

const partnerHint = { kind: "partner-with", partnerName: "Krav, the Unredeemed" } as const;
const hintText = "Partner with Krav, the Unredeemed. You may add that commander as a second commander.";
const artOracleId = "40000000-0000-4000-8000-000000000001";
const artPrintingId = "30000000-0000-4000-8000-000000000001";
const art2OracleId = "40000000-0000-4000-8000-000000000002";
const art2PrintingId = "30000000-0000-4000-8000-000000000002";
const partnerOracleId = "40000000-0000-4000-8000-000000000022";
const partnerPrintingId = "30000000-0000-4000-8000-000000000022";

type SeedEntry = {
  name: string;
  board: "commander" | "mainboard";
  oracleId: string;
  printingId: string;
};

async function prepare(page: Page, hint?: typeof partnerHint, entries: SeedEntry[] = []) {
  const healthResponse = await page.request.get("/api/health");
  const health = await healthResponse.json();
  const headers = { Origin: new URL(healthResponse.url()).origin, "x-mtg-tool-write-token": health.writeToken };
  const created = await page.request.post("/api/decks", {
    headers,
    data: { title: `Partner warning ${Date.now()}` },
  });
  expect(created.ok()).toBe(true);
  const saved = await created.json();
  // A valid header needs a Commander and 100 draft playable cards.
  const seeded = entries.length
    ? entries
    : [{ name: "Fixture Commander", board: "commander" as const, oracleId: artOracleId, printingId: artPrintingId }];
  const withCommander = seeded.some((entry) => entry.board === "commander")
    ? seeded
    : [
        { name: "Fixture Commander", board: "commander" as const, oracleId: artOracleId, printingId: artPrintingId },
        ...seeded,
      ];
  const complete = [
    ...withCommander,
    ...Array.from({ length: Math.max(0, 100 - withCommander.length) }, (_, index) => ({
      name: `Padding Card ${String(index + 1).padStart(2, "0")}`,
      board: "mainboard" as const,
      oracleId: art2OracleId,
      printingId: art2PrintingId,
    })),
  ];
  let document = {
    ...saved.document,
    version: {
      ...saved.document.version,
      entries: complete.map((entry) => ({
        entryId: randomUUID(),
        name: entry.name,
        board: entry.board,
        quantity: 1,
        identity: { state: "known", oracleId: entry.oracleId },
        printing: { state: "unlocked" },
      })),
    },
  };
  const revised = await page.request.post(`/api/decks/${saved.document.deckId}/versions`, {
    headers,
    data: {
      document,
      expectedActiveVersionId: saved.document.version.versionId,
      expectedCatalogReview: saved.catalogReview,
    },
  });
  expect(revised.ok(), await revised.text()).toBe(true);
  document = (await revised.json()).document;
  await page.route(`**/api/decks/${document.deckId}`, async (route) => {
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
              deckId: document.deckId,
              deckVersionId: versionId,
              deckRevision: 1,
              ...(hint ? { commanderPartnerHint: hint } : {}),
              result: {
                schemaVersion: 1,
                state: "valid",
                format: "commander-paper-multiplayer",
                playableQuantity: 100,
                requiredPlayableQuantity: 100,
                issues: [],
              },
            },
          },
        },
      },
    });
  });
  return document;
}

async function focusByKeyboard(page: Page, selector: string) {
  for (let index = 0; index < 80; index++) {
    await page.keyboard.press("Tab");
    if (await page.evaluate((target) => document.activeElement?.matches(target) ?? false, selector)) return;
  }
  throw new Error(`Keyboard focus never reached ${selector}`);
}

test("partner reminder is advisory, collapsed, keyboard operable and axe-clean at 1280/390 @mobile", async ({
  page,
}, info) => {
  const document = await prepare(page, partnerHint);
  await page.goto(`/#decks/${document.deckId}`);
  const summary = page.getByLabel("Deck validation summary");
  const status = summary.locator(".deck-validation-state--valid");
  await expect(status).toHaveText("Legal");
  const toggle = summary.getByRole("button", {
    name: "Commander partner hint: Partner with Krav, the Unredeemed",
  });
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  const text = summary.getByText(hintText, { exact: true });
  await expect(text).toBeHidden();
  // The advisory never adds an invalid/unknown detail.
  await expect(summary.getByText("Why this deck is not legal")).toHaveCount(0);
  await expect(summary.getByText("Why validation is unknown")).toHaveCount(0);

  await focusByKeyboard(page, ".deck-partner-hint-toggle");
  expect(await toggle.evaluate((element) => getComputedStyle(element).outlineStyle)).toBe("solid");
  expect(await toggle.evaluate((element) => getComputedStyle(element).outlineWidth)).toBe("2px");
  await page.keyboard.press("Enter");
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(text).toBeVisible();
  await page.keyboard.press("Space");
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(text).toBeHidden();

  for (const viewport of [
    { width: 1280, height: 720 },
    { width: 390, height: 844 },
  ]) {
    await page.setViewportSize(viewport);
    if ((await toggle.getAttribute("aria-expanded")) === "false") await toggle.click();
    await expect(text).toBeVisible();
    const axe = await new AxeBuilder({ page }).include(".deck-validation-summary").analyze();
    expect(axe.violations).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  }
  await page.screenshot({ path: `.local/partner-warning-${info.project.name}.png` });
});

test("partner reminder is absent without a sourced partner hint", async ({ page }) => {
  const document = await prepare(page);
  await page.goto(`/#decks/${document.deckId}`);
  const summary = page.getByLabel("Deck validation summary");
  await expect(summary.locator(".deck-validation-state--valid")).toHaveText("Legal");
  await expect(summary.locator(".deck-partner-hint")).toHaveCount(0);
});

test("partner reminder hides once the draft holds a second Commander after a move", async ({ page }) => {
  const document = await prepare(page, partnerHint, [
    { name: "Fixture Art 01", board: "commander", oracleId: artOracleId, printingId: artPrintingId },
    { name: "Partner Test", board: "mainboard", oracleId: partnerOracleId, printingId: partnerPrintingId },
  ]);
  await page.goto(`/#decks/${document.deckId}`);
  await openEditableList(page);
  const summary = page.getByLabel("Deck validation summary");
  const toggle = summary.getByRole("button", {
    name: "Commander partner hint: Partner with Krav, the Unredeemed",
  });
  await expect(toggle).toBeVisible();
  const commanderRows = page.locator('section[aria-label="Commander"] .deck-entry-row');
  await expect(commanderRows).toHaveCount(1);

  await page
    .locator('section[aria-label="Mainboard"] .deck-entry-row')
    .filter({ hasText: "Partner Test" })
    .click({ button: "right" });
  await page
    .getByRole("menu", { name: "Partner Test actions" })
    .getByRole("menuitem", { name: "Move to commander" })
    .click();

  await expect(commanderRows).toHaveCount(2);
  await expect(summary.locator(".deck-partner-hint")).toHaveCount(0);

  await page
    .locator('section[aria-label="Commander"] .deck-entry-row')
    .filter({ hasText: "Partner Test" })
    .click({ button: "right" });
  await page.getByRole("menu", { name: "Partner Test actions" }).getByRole("menuitem", { name: "Move to…" }).click();
  await page
    .getByRole("menu", { name: "Move to", exact: true })
    .getByRole("menuitem", { name: "Mainboard", exact: true })
    .click();

  await expect(commanderRows).toHaveCount(1);
  await expect(toggle).toHaveCount(0);
});
