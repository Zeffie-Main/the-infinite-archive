import { randomUUID } from "node:crypto";
import { expect, type Page, test } from "@playwright/test";
import type { DeckVersion } from "../../packages/shared/src/index.js";
import { closeSearchOptions, openSearchOptions } from "./build-search-helpers.js";
import { clickBuildSave, saveBuildDraft } from "./deck-actions-helpers.js";

async function seedDeck(page: Page, title: string) {
  const health = await (await page.request.get("/api/health")).json();
  const headers = { Origin: "http://127.0.0.1:4311", "x-mtg-tool-write-token": health.writeToken };
  const created = await page.request.post("/api/decks", { headers, data: { title } });
  expect(created.ok(), await created.text()).toBe(true);
  const { document, catalogReview } = await created.json();
  const entryId = randomUUID();
  const saved = await page.request.post(`/api/decks/${document.deckId}/versions`, {
    headers,
    data: {
      expectedActiveVersionId: document.version.versionId,
      expectedCatalogReview: catalogReview,
      document: {
        ...document,
        version: {
          ...document.version,
          entries: [
            {
              entryId,
              board: "mainboard",
              name: "Fixture Art 01",
              quantity: 2,
              identity: { state: "known", oracleId: "40000000-0000-4000-8000-000000000001" },
              printing: {
                state: "printing",
                printingId: "30000000-0000-4000-8000-000000000001",
                finish: { state: "exact", value: "nonfoil" },
              },
            },
          ],
        },
      },
    },
  });
  expect(saved.ok(), await saved.text()).toBe(true);
  return document.deckId as string;
}

const toggle = (page: Page) => page.getByRole("button", { name: "Build mode", exact: true });
const search = (page: Page) => page.getByPlaceholder("Add cards", { exact: true });
const results = (page: Page) => page.getByRole("group", { name: "Card search results" });
const result = (page: Page, name: string) => results(page).getByRole("button").filter({ hasText: name });

async function savedVersion(page: Page, deckId: string): Promise<DeckVersion> {
  const response = await page.request.get(`/api/decks/${deckId}`);
  expect(response.ok()).toBe(true);
  return (await response.json()).document.version;
}

async function openBuildSearch(page: Page) {
  const deckId = await seedDeck(page, `Builder search ${randomUUID()}`);
  await page.goto(`/#decks/${deckId}`);
  await toggle(page).click();
  await expect(search(page)).toBeVisible();
  return deckId;
}

test("build-mode search adds the same card by click then raises its quantity by Enter @mobile", async ({ page }) => {
  const deckId = await openBuildSearch(page);
  const before = await savedVersion(page, deckId);
  const name = "Fixture Art 02";
  await openSearchOptions(page);
  await page.getByLabel("Destination").selectOption("sideboard");
  await page.getByRole("spinbutton", { name: "Quantity" }).fill("3");
  const sideboard = page.getByRole("region", { name: "Sideboard", exact: true });

  for (const [index, method] of ["click", "Enter"].entries()) {
    await search(page).fill(name);
    const card = result(page, name);
    await expect(card).toHaveText(name);
    if (method === "click") await card.click();
    if (method === "Enter") {
      await card.focus();
      await page.keyboard.press("Enter");
    }
    // The panel stays open over the wrapped bar on a phone; close it before Save.
    await closeSearchOptions(page);
    await saveBuildDraft(page);
    await expect.poll(async () => (await savedVersion(page, deckId)).revision).toBe(before.revision + index + 1);
    const saved = await savedVersion(page, deckId);
    expect(saved.entries).toHaveLength(2);
    expect(saved.entries.filter((entry) => entry.name === name)).toEqual([
      expect.objectContaining({
        name,
        board: "sideboard",
        quantity: (index + 1) * 3,
        printing: {
          state: "printing",
          printingId: "30000000-0000-4000-8000-000000000002",
          finish: { state: "exact", value: "nonfoil" },
        },
      }),
    ]);
    await expect(sideboard.getByRole("heading", { level: 3 })).toHaveText(`Sideboard ${(index + 1) * 3}`);
  }
});

test("build-mode search lists name-only rows and handles empty results @mobile", async ({ page }) => {
  await openBuildSearch(page);
  await search(page).fill("Fixture Art");
  await expect(result(page, "Fixture Art 01")).toHaveText("Fixture Art 01");
  await expect(result(page, "Fixture Art 02")).toHaveText("Fixture Art 02");
  await expect(result(page, "Fixture Art 03")).toHaveText("Fixture Art 03");
  const response = page.waitForResponse(
    (response) => new URL(response.url()).searchParams.get("q") === "Missing fixture card" && response.ok(),
  );
  await search(page).fill("Missing fixture card");
  await response;
  await expect(results(page)).toHaveText("No matching cards in the active local catalog.");
});

test("build-mode search disappears when locked and the local deck filter still works @mobile", async ({ page }) => {
  await openBuildSearch(page);
  await toggle(page).click();
  await expect(search(page)).toHaveCount(0);
  const filter = page.getByRole("searchbox", { name: "Search cards", exact: true });
  const card = page.getByRole("button", { name: "View Fixture Art 01 card details" }).first();
  await expect(card).toBeVisible();
  await filter.fill("Fixture Art 02");
  await expect(card).toHaveCount(0);
  await filter.clear();
  await expect(card).toBeVisible();
});

test("build-mode search reports a failed add and preserves the saved revision @mobile", async ({ page }) => {
  const deckId = await openBuildSearch(page);
  const before = await savedVersion(page, deckId);
  await page.route(`**/api/decks/${deckId}/versions`, (route) =>
    route.request().method() === "POST"
      ? route.fulfill({ status: 500, json: { error: "Fixture add failure" } })
      : route.continue(),
  );
  await search(page).fill("Fixture Art 02");
  await result(page, "Fixture Art 02").click();
  await clickBuildSave(page);
  await expect(page.locator(".deck-save-failure")).toContainText("Fixture add failure");
  expect(await savedVersion(page, deckId)).toEqual(before);
});
