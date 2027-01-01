import { randomUUID } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import type { DeckEntryCatalogFactsResponse } from "../../packages/shared/src/index.js";

// Fixture Art 01: Creature, MV 2, green. 02: Artifact, MV 2, colorless. 03: Creature, MV 4, red.
const authored = {
  "Fixture Art 01": { type: "Creature", manaValue: 2, colors: ["G"] },
  "Fixture Art 02": { type: "Artifact", manaValue: 2, colors: [] },
  "Fixture Art 03": { type: "Creature", manaValue: 4, colors: ["R"] },
} as const;

async function seedDeck(page: Page) {
  const health = await (await page.request.get("/api/health")).json();
  const headers = { Origin: "http://127.0.0.1:4311", "x-mtg-tool-write-token": health.writeToken };
  const created = await page.request.post("/api/decks", { headers, data: { title: `Focus ${randomUUID()}` } });
  expect(created.ok(), await created.text()).toBe(true);
  const { document, catalogReview } = await created.json();
  const entries = [1, 2, 3].map((index) => ({
    board: "mainboard",
    entryId: randomUUID(),
    name: `Fixture Art 0${index}`,
    quantity: 1,
    identity: { state: "known", oracleId: `40000000-0000-4000-8000-00000000000${index}` },
    printing: {
      state: "printing",
      printingId: `30000000-0000-4000-8000-00000000000${index}`,
      finish: { state: "exact", value: "nonfoil" },
    },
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
  const names = new Map<string, keyof typeof authored>(
    entries.map((entry) => [entry.entryId, entry.name as keyof typeof authored]),
  );
  await page.route("**/api/decks/*/versions/*/facts", async (route) => {
    const response = await route.fetch();
    const body: DeckEntryCatalogFactsResponse = await response.json();
    body.facts = body.facts.map((fact) => {
      const card = authored[names.get(fact.entryId as string) ?? "Fixture Art 01"];
      return {
        ...fact,
        type: { state: "known", value: card.type },
        manaValue: { state: "known", value: card.manaValue },
        colors: { state: "known", value: [...card.colors] },
      };
    });
    await route.fulfill({ response, json: body });
  });
  return document.deckId as string;
}

const stats = (page: Page) => page.getByRole("region", { name: "Stats", exact: true });
const focusBar = (page: Page) => page.getByRole("region", { name: "Chart focus" });
const card = (page: Page, name: string) =>
  page.locator("[data-entry-id]").filter({ has: page.getByRole("button", { name: new RegExp(`^(View )?${name}`) }) });
const curve = (page: Page, value: number, count: number) =>
  stats(page).getByRole("button", { name: `Mana value ${value}: ${count} ${count === 1 ? "card" : "cards"}` });

async function open(page: Page) {
  const deckId = await seedDeck(page);
  await page.goto(`/#decks/${deckId}`);
  await page.getByRole("button", { name: "Build mode", exact: true }).click();
  await expect(curve(page, 2, 2)).toBeVisible();
  return deckId;
}

const revision = async (page: Page, deckId: string) =>
  (await (await page.request.get(`/api/decks/${deckId}`)).json()).document.version.revision;

test("build-mode chart focus dims cards outside the bar and toggles off @mobile", async ({ page }) => {
  const deckId = await open(page);
  const before = await revision(page, deckId);
  await expect(curve(page, 2, 2)).toHaveAttribute("aria-pressed", "false");
  await curve(page, 2, 2).click();
  await expect(curve(page, 2, 2)).toHaveAttribute("aria-pressed", "true");
  await expect(focusBar(page)).toContainText("Mana value 2 (2)");
  await expect(card(page, "Fixture Art 03")).toHaveAttribute("data-dimmed", "true");
  await expect(card(page, "Fixture Art 01")).not.toHaveAttribute("data-dimmed");
  await expect(card(page, "Fixture Art 02")).not.toHaveAttribute("data-dimmed");
  // Dimmed cards stay visible and operable.
  await expect(card(page, "Fixture Art 03").getByRole("button", { name: /^View Fixture Art 03/ })).toBeEnabled();

  await stats(page).getByRole("button", { name: /Green/ }).click();
  await expect(curve(page, 2, 2)).toHaveAttribute("aria-pressed", "false");
  await expect(card(page, "Fixture Art 02")).toHaveAttribute("data-dimmed", "true");
  await expect(card(page, "Fixture Art 01")).not.toHaveAttribute("data-dimmed");
  await stats(page)
    .getByRole("button", { name: /Creature/ })
    .click();
  await expect(card(page, "Fixture Art 02")).toHaveAttribute("data-dimmed", "true");
  await expect(card(page, "Fixture Art 03")).not.toHaveAttribute("data-dimmed");
  await stats(page)
    .getByRole("button", { name: /Creature/ })
    .click();
  await expect(focusBar(page)).toBeHidden();
  await expect(page.locator("[data-dimmed]")).toHaveCount(0);

  await curve(page, 4, 1).click();
  await focusBar(page).getByRole("button", { name: "Clear" }).click();
  await expect(page.locator("[data-dimmed]")).toHaveCount(0);
  expect(await revision(page, deckId)).toBe(before);
});

test("build-mode chart focus: clicks outside a bar's edges do not toggle it @mobile", async ({ page }, testInfo) => {
  await open(page);
  const button = curve(page, 2, 2);
  const bar = button.locator(".deck-stats-curve-bar");
  await bar.evaluate((element) => element.scrollIntoView({ block: "center", behavior: "instant" }));
  const box = await button.boundingBox();
  const barBox = await bar.boundingBox();
  expect(box, "curve button has a box").not.toBeNull();
  expect(barBox, "curve bar has a box").not.toBeNull();
  if (!box || !barBox) return;
  // The hit box begins and ends with the visible bar, not its old 0.2rem padding and 1 px border.
  expect(box.x).toBeCloseTo(barBox.x, 0);
  expect(box.x + box.width).toBeCloseTo(barBox.x + barBox.width, 0);
  console.log(
    `${testInfo.project.name} WCAG 2.5.8: button ${box.width.toFixed(1)}x${box.height.toFixed(1)} px; visible bar ${barBox.width.toFixed(1)}x${barBox.height.toFixed(1)} px`,
  );
  const middle = barBox.y + barBox.height / 2;
  // 2 px outside the bar was inside the old 3.2 px inline padding plus border.
  await page.mouse.click(barBox.x - 2, middle);
  await expect(button).toHaveAttribute("aria-pressed", "false");
  await expect(focusBar(page)).toBeHidden();
  await page.mouse.click(barBox.x + barBox.width + 2, middle);
  await expect(button).toHaveAttribute("aria-pressed", "false");
  await expect(focusBar(page)).toBeHidden();
  await page.mouse.click(barBox.x + barBox.width / 2, middle);
  await expect(button).toHaveAttribute("aria-pressed", "true");
  // The removed inline border is replaced by an inset ring on the pressed bar.
  expect(await button.evaluate((element) => getComputedStyle(element).boxShadow)).toContain("inset");
});

test("build-mode chart focus works from the keyboard and Escape clears it before selection @mobile", async ({
  page,
}) => {
  await open(page);
  await curve(page, 4, 1).focus();
  await page.keyboard.press("Enter");
  await expect(curve(page, 4, 1)).toHaveAttribute("aria-pressed", "true");
  await expect(card(page, "Fixture Art 01")).toHaveAttribute("data-dimmed", "true");
  await page.keyboard.press("Space");
  await expect(page.locator("[data-dimmed]")).toHaveCount(0);

  await page.getByRole("button", { name: "Select", exact: true }).click();
  await curve(page, 4, 1).click();
  await page.keyboard.press("Escape");
  await expect(focusBar(page)).toBeHidden();
  await expect(page.getByRole("region", { name: "Selection actions" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("region", { name: "Selection actions" })).toBeHidden();
});

test("build-mode chart focus clears with a status when its last card leaves and fits 390 px @mobile", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await open(page);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(
    (await new AxeBuilder({ page }).include(".build-workspace").include("#build-stats-section").analyze()).violations,
  ).toEqual([]);
  await curve(page, 4, 1).click();
  await page.getByRole("button", { name: "Select", exact: true }).click();
  await page.getByRole("checkbox", { name: "Select Fixture Art 03", exact: true }).check();
  await page
    .getByRole("region", { name: "Selection actions" })
    .locator("label")
    .filter({ hasText: /^Action/ })
    .locator("select")
    .selectOption("remove");
  await page.getByRole("region", { name: "Selection actions" }).getByRole("button", { name: "Apply" }).click();
  await expect(focusBar(page)).toBeHidden();
  await expect(page.getByText("Chart focus cleared: no mana value 4 left.")).toBeVisible();
  await expect(page.locator("[data-dimmed]")).toHaveCount(0);
});
