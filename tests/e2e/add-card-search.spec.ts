import { randomUUID } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { closeSearchOptions, openSearchOptions } from "./build-search-helpers.js";
import { saveBuildDraft } from "./deck-actions-helpers.js";

// The acceptance fixture adds Island with two paper printings (2020 and 2026).
const islandOracleId = "50000000-0000-4000-8000-000000000001";
const newestIslandPrintingId = "50000000-0000-4000-8000-000000000003";

async function createDeck(page: Page, title: string) {
  const health = await (await page.request.get("/api/health")).json();
  const created = await page.request.post("/api/decks", {
    headers: { Origin: "http://127.0.0.1:4311", "x-mtg-tool-write-token": health.writeToken },
    data: { title },
  });
  expect(created.ok(), await created.text()).toBe(true);
  return (await created.json()).document.deckId as string;
}

async function savedEntries(page: Page, deckId: string) {
  const saved = await page.request.get(`/api/decks/${deckId}`);
  expect(saved.ok(), await saved.text()).toBe(true);
  return (await saved.json()).document.version.entries as Array<{
    name: string;
    board: string;
    quantity: number;
  }>;
}

function expectIslandEntry(entry: Awaited<ReturnType<typeof savedEntries>>[number], board: string, quantity: number) {
  expect(entry).toMatchObject({
    name: "Island",
    board,
    quantity,
    identity: { state: "known", oracleId: islandOracleId },
    printing: {
      state: "printing",
      printingId: newestIslandPrintingId,
      finish: { state: "exact", value: "nonfoil" },
    },
  });
}

test("add-card search shows one Island row with its art and adds the newest printing @mobile", async ({ page }) => {
  const deckId = await createDeck(page, `Add Island ${randomUUID()}`);
  await page.goto(`/#decks/${deckId}`);

  const search = page.getByRole("searchbox", { name: "Search cards to add" });
  await search.fill("Island");
  const results = page.getByRole("group", { name: "Card search results" });
  const row = results.getByRole("button", { name: "Island", exact: true });
  await expect(row).toHaveText("Island");
  await expect(results.getByRole("button")).toHaveCount(1);
  await expect(row.locator(".deck-construction-result-thumb img")).toHaveAttribute(
    "src",
    new RegExp(newestIslandPrintingId),
  );

  // The row art is the only preview; hovering does not open a separate popup.
  await row.hover();
  await expect(page.locator(".deck-construction-card-preview")).toHaveCount(0);

  await row.click();
  await expect.poll(async () => (await savedEntries(page, deckId)).length).toBe(1);
  expectIslandEntry((await savedEntries(page, deckId))[0]!, "mainboard", 1);

  const saved = await (await page.request.get(`/api/decks/${deckId}`)).json();
  const facts = await (
    await page.request.get(`/api/decks/${deckId}/versions/${saved.document.version.versionId}/facts`)
  ).json();
  expect(facts.facts[0].art).toMatchObject({ state: "known", printingId: newestIslandPrintingId });
});

test("build add-card search adds Island by keyboard with the build quantity and board @mobile", async ({ page }) => {
  const deckId = await createDeck(page, `Build Island ${randomUUID()}`);
  await page.goto(`/#decks/${deckId}`);
  await page.getByRole("button", { name: "Build mode", exact: true }).click();

  // The panel stays open while the search is typed, so set it before searching.
  await openSearchOptions(page);
  await page.getByLabel("Destination").selectOption("sideboard");
  await page.getByRole("spinbutton", { name: "Quantity" }).fill("2");
  const search = page.getByPlaceholder("Add cards", { exact: true });
  await search.fill("Island");
  const row = page
    .getByRole("group", { name: "Card search results" })
    .getByRole("button", { name: "Island", exact: true });
  await expect(row).toHaveText("Island");

  // Keyboard highlight shows no separate popup either.
  await row.focus();
  await expect(page.locator(".deck-construction-card-preview")).toHaveCount(0);
  await page.keyboard.press("Enter");
  // The panel stays open over the wrapped bar on a phone; close it before Save.
  await closeSearchOptions(page);
  await saveBuildDraft(page);

  await expect.poll(async () => (await savedEntries(page, deckId)).length).toBe(1);
  expectIslandEntry((await savedEntries(page, deckId))[0]!, "sideboard", 2);
});

test("add-card suggestion rows show Add-card art, a flat surface and a hairline separator @mobile", async ({
  page,
}) => {
  const deckId = await createDeck(page, `Suggestion rows ${randomUUID()}`);
  await page.goto(`/#decks/${deckId}`);
  await page.getByRole("searchbox", { name: "Search cards to add" }).fill("Fixture Art");

  const results = page.getByRole("group", { name: "Card search results" });
  const rows = results.getByRole("button");
  await expect(rows).toHaveCount(10);
  const first = rows.first();
  const second = rows.nth(1);

  // Each row carries the art of the same printing the add will use.
  await expect(first.locator(".deck-construction-result-thumb img")).toHaveAttribute(
    "src",
    /30000000-0000-4000-8000-000000000001/,
  );
  expect(await second.locator(".deck-construction-result-thumb img").count()).toBe(1);
  const thumbBox = await first.locator(".deck-construction-result-thumb").boundingBox();
  expect(thumbBox).not.toBeNull();
  expect(thumbBox!.width).toBe(42);
  expect(thumbBox!.height).toBe(30);

  // Rows are flat on the dropdown surface; only a hairline separates them.
  expect(await first.evaluate((element) => getComputedStyle(element).backgroundColor)).toBe("rgba(0, 0, 0, 0)");
  expect(await first.evaluate((element) => getComputedStyle(element).borderTopWidth)).toBe("0px");
  expect(await second.evaluate((element) => getComputedStyle(element).borderTopWidth)).toBe("1px");
  expect(await second.evaluate((element) => getComputedStyle(element).borderTopStyle)).toBe("solid");
  expect(await second.evaluate((element) => getComputedStyle(element).borderTopColor)).toBe(
    "color(srgb 0.901961 0.901961 0.901961 / 0.08)",
  );

  // Hover still paints the row, without turning it back into a box or opening a popup.
  await first.hover();
  expect(await first.evaluate((element) => getComputedStyle(element).backgroundColor)).not.toBe("rgba(0, 0, 0, 0)");
  await expect(page.locator(".deck-construction-card-preview")).toHaveCount(0);
  expect((await new AxeBuilder({ page }).include(".deck-construction-search-field").analyze()).violations).toEqual([]);
});

test("add-card search finds a card by its flavor name and shows the Oracle name with it", async ({ page }) => {
  const deckId = await createDeck(page, `Add flavor ${randomUUID()}`);
  await page.goto(`/#decks/${deckId}`);

  await page.getByRole("searchbox", { name: "Search cards to add" }).fill("Plankton");
  const results = page.getByRole("group", { name: "Card search results" });
  await expect(results.getByRole("button")).toHaveCount(1);
  await expect(results.getByRole("button")).toContainText("Plankton, Tiny Tyrant");
  await expect(results.locator(".deck-construction-result-alias")).toHaveText("Skrelv, Defector Mite · SLD #1926");
});
