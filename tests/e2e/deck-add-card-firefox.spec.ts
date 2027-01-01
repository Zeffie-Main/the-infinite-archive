import { randomUUID } from "node:crypto";
import { expect, type Page, test } from "@playwright/test";
import { openEditableList } from "./deck-actions-helpers.js";

const origin = "http://127.0.0.1:4311";
const oracleId = "40000000-0000-4000-8000-000000000001";
const printingId = "30000000-0000-4000-8000-000000000001";

// Firefox users matter too; prove the add-card search there without a new lane.
// No @mobile tag, so only the chromium-desktop project launches this Firefox run.
// The config names a Chromium channel, which Firefox cannot start.
// biome-ignore lint/correctness/noEmptyPattern: Playwright only accepts a destructured first argument.
test.use({ browserName: "firefox", channel: [async ({}, use) => use(undefined), { scope: "worker" }] });

async function seedDeck(page: Page, title: string) {
  const health = await (await page.request.get("/api/health")).json();
  const headers = { Origin: origin, "x-mtg-tool-write-token": health.writeToken };
  const created = await page.request.post("/api/decks", { headers, data: { title } });
  expect(created.ok(), await created.text()).toBe(true);
  const saved = await created.json();
  const document = {
    ...saved.document,
    version: {
      ...saved.document.version,
      entries: [
        {
          entryId: randomUUID(),
          name: "Fixture Art 01",
          board: "mainboard",
          quantity: 1,
          identity: { state: "known", oracleId },
          printing: { state: "printing", printingId, finish: { state: "exact", value: "nonfoil" } },
        },
      ],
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
  return saved.document.deckId as string;
}

test("Deck add-card search hides on blur and clears with the X (Firefox)", async ({ page }) => {
  const deckId = await seedDeck(page, `Firefox add-card ${Date.now().toString(36)}`);
  await page.goto(`/#decks/${deckId}`);
  await openEditableList(page);

  const input = page.locator("#deck-card-search");
  const results = page.getByRole("group", { name: "Card search results", exact: true });
  const clear = page.getByRole("button", { name: "Clear card search", exact: true });
  await expect(input).toBeVisible({ timeout: 15_000 });
  await expect(input).toBeEnabled();

  await input.fill("Fixture Art");
  await expect(results).toBeVisible({ timeout: 15_000 });
  const firstResult = results.getByRole("button").first();
  await expect(firstResult).toBeVisible();
  await expect(firstResult).toBeEnabled();

  // Tabbing through Clear, Collection only, Search options and Firefox's
  // scrollable results group must keep the results visible.
  for (let step = 0; step < 5; step += 1) {
    if (await firstResult.evaluate((node) => node.ownerDocument.activeElement === node)) break;
    await page.keyboard.press("Tab");
    await expect(results).toBeVisible();
  }
  await expect(firstResult).toBeFocused();
  await expect(results).toBeVisible();

  // A real click outside the field dismisses the group without losing the query.
  await page.locator("#decks-title").click();
  await expect(results).toBeHidden();
  await expect(input).toHaveValue("Fixture Art");

  await input.focus();
  await expect(results).toBeVisible();

  await clear.click();
  await expect(input).toHaveValue("");
  await expect(results).toBeHidden();
  await expect(input).toBeFocused();
});
