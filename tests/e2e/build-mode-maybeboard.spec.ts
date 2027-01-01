import { randomUUID } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { clickBuildSave, saveBuildDraft } from "./deck-actions-helpers.js";
import type { DeckEntryCatalogFactsResponse } from "../../packages/shared/src/index.js";

async function seedDeck(page: Page) {
  const health = await (await page.request.get("/api/health")).json();
  const headers = { Origin: "http://127.0.0.1:4311", "x-mtg-tool-write-token": health.writeToken };
  const created = await page.request.post("/api/decks", {
    headers,
    data: { title: `Maybeboard ${randomUUID()}` },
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
          entries: ["mainboard", "sideboard", "considering"].map((board, index) => ({
            board,
            entryId: randomUUID(),
            name: `Fixture Art 0${index + 1}`,
            quantity: 1,
            identity: { state: "known", oracleId: `40000000-0000-4000-8000-00000000000${index + 1}` },
            printing: {
              state: "printing",
              printingId: `30000000-0000-4000-8000-00000000000${index + 1}`,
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

const toggle = (page: Page) => page.getByRole("button", { name: "Build mode", exact: true });
const board = (page: Page, name: string) => page.getByRole("region", { name, exact: true });
const maybe = (page: Page) => board(page, "Maybeboard").locator("h3, h4").first();
const row = (page: Page, id: string) => page.locator(`.build-workspace [data-entry-id="${id}"]`);

async function savedVersion(page: Page, deckId: string) {
  return (await (await page.request.get(`/api/decks/${deckId}`)).json()).document.version;
}

test("build-mode moves maybeboard entries without changing playable counts or stats @mobile", async ({ page }) => {
  const deckId = await seedDeck(page);
  const before = await savedVersion(page, deckId);
  const [, side, considering] = before.entries;
  await page.route(`**/api/decks/${deckId}/versions/*/facts`, async (route) => {
    const response = await route.fetch();
    const body: DeckEntryCatalogFactsResponse = await response.json();
    // The authored art fixture has no mana value. Supply a known bucket so Stats shows the Summary and charts.
    body.facts = body.facts.map((fact) => ({ ...fact, manaValue: { state: "known", value: 2 } }));
    await route.fulfill({ response, json: body });
  });
  await page.goto(`/#decks/${deckId}`);
  await toggle(page).click();
  const stats = page.getByRole("region", { name: "Stats", exact: true });
  const summary = stats.getByRole("region", { name: "Summary" });
  await expect(summary).toContainText("1 card");
  await expect(stats.getByRole("button", { name: "Creature: 1" })).toBeVisible();
  await expect(stats.getByRole("button", { name: "Green: 1" })).toBeVisible();
  await expect(maybe(page)).toHaveText("Maybeboard 1");
  await expect(board(page, "Maybeboard")).toContainText("Fixture Art 03");
  await expect(page.locator(".build-slot--canvas")).not.toContainText("Considering");
  expect(
    await board(page, "Sideboard").evaluate((el) => {
      const canvas = el.closest(".build-slot--canvas")!;
      const maybeboard = canvas.querySelector('[aria-label="Maybeboard"]')!;
      return Boolean(el.compareDocumentPosition(maybeboard) & Node.DOCUMENT_POSITION_FOLLOWING);
    }),
  ).toBe(true);

  await row(page, side.entryId)
    .getByRole("button", { name: /View Fixture Art 02 card details, quantity/ })
    .click({ button: "right" });
  await page.getByRole("menuitem", { name: "Move to…" }).click();
  await page.getByRole("menu", { name: "Move to", exact: true }).getByRole("menuitem", { name: "Maybeboard" }).click();
  await expect(maybe(page)).toHaveText("Maybeboard 2");
  await expect(board(page, "Maybeboard").locator(`[data-entry-id="${side.entryId}"]`)).toBeVisible();
  await saveBuildDraft(page);
  await expect.poll(async () => (await savedVersion(page, deckId)).revision).toBe(before.revision + 1);
  await row(page, considering.entryId)
    .getByRole("button", { name: /View Fixture Art 03 card details, quantity/ })
    .click({ button: "right" });
  await page.getByRole("menuitem", { name: "Move to…" }).click();
  await page
    .getByRole("menu", { name: "Move to", exact: true })
    .getByRole("menuitem", { name: "Automatic category" })
    .click();
  await expect(maybe(page)).toHaveText("Maybeboard 1");
  await expect(board(page, "Mainboard").locator(`[data-entry-id="${considering.entryId}"]`)).toBeVisible();
  await saveBuildDraft(page);
  await expect.poll(async () => (await savedVersion(page, deckId)).revision).toBe(before.revision + 2);
  await expect(summary).toContainText("2 cards");
  const moved = await savedVersion(page, deckId);
  expect(moved.revision).toBe(before.revision + 2);
  expect(moved.entries).toEqual([
    before.entries[0],
    { ...considering, board: "mainboard" },
    { ...side, board: "maybeboard" },
  ]);

  await page.reload();
  await toggle(page).click();
  await expect(maybe(page)).toHaveText("Maybeboard 1");
  // An empty Sideboard shows no group, so move it back through the menu.
  await expect(board(page, "Sideboard")).toHaveCount(0);
  await row(page, side.entryId)
    .getByRole("button", { name: /View Fixture Art 02 card details, quantity/ })
    .click({ button: "right" });
  await page.getByRole("menuitem", { name: "Move to…" }).click();
  await page.getByRole("menu", { name: "Move to", exact: true }).getByRole("menuitem", { name: "Sideboard" }).click();
  await expect(board(page, "Maybeboard")).toHaveCount(0);
  await expect(board(page, "Sideboard").locator(`[data-entry-id="${side.entryId}"]`)).toBeVisible();
  await saveBuildDraft(page);
  await expect.poll(async () => (await savedVersion(page, deckId)).entries).toContainEqual(side);
  // The last save refetches facts; let that handler finish before teardown disposes its response.
  await page.unrouteAll({ behavior: "wait" });
});

test("build-mode maybeboard is a visible board with a heading and count at a narrow viewport @mobile", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const deckId = await seedDeck(page);
  await page.goto(`/#decks/${deckId}`);
  await toggle(page).click();
  await expect(board(page, "Maybeboard")).toBeVisible();
  await expect(maybe(page)).toHaveText("Maybeboard 1");
  await expect(board(page, "Maybeboard")).toContainText("Fixture Art 03");
  await expect(page.locator(".build-slot--canvas details")).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect((await new AxeBuilder({ page }).include(".build-workspace").analyze()).violations).toEqual([]);
});

test("build-mode keeps both boards and reports a failed maybeboard move @mobile", async ({ page }) => {
  const deckId = await seedDeck(page);
  const before = await savedVersion(page, deckId);
  await page.goto(`/#decks/${deckId}`);
  await toggle(page).click();
  await page.route(`**/api/decks/${deckId}/versions`, (route) =>
    route.request().method() === "POST"
      ? route.fulfill({ status: 500, json: { error: "Fixture maybeboard save failure" } })
      : route.continue(),
  );
  const card = page.getByRole("button", { name: /View Fixture Art 01 card details, quantity/ });
  await card.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Move to…" }).click();
  await page.getByRole("menu", { name: "Move to", exact: true }).getByRole("menuitem", { name: "Maybeboard" }).click();
  await clickBuildSave(page);
  const failure = page.locator(".deck-save-failure");
  await expect(failure).toContainText("Fixture maybeboard save failure");
  expect(await savedVersion(page, deckId)).toEqual(before);
  await failure.getByRole("button", { name: "Discard", exact: true }).click();
  await expect(
    board(page, "Mainboard").getByRole("button", { name: /View Fixture Art 01 card details, quantity/ }),
  ).toBeVisible();
  await expect(maybe(page)).toHaveText("Maybeboard 1");
  expect(await savedVersion(page, deckId)).toEqual(before);
});
