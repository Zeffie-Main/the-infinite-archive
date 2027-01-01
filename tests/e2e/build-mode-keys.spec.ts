import { randomUUID } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import type { DeckEntryCatalogFactsResponse } from "../../packages/shared/src/index.js";
import { saveBuildDraft } from "./deck-actions-helpers.js";

// Fixture Art 01 has two copies; 02 and 03 have one. 02 is a Creature, MV 2, so chart focus has a bar to press.
async function seedDeck(page: Page) {
  const health = await (await page.request.get("/api/health")).json();
  const headers = { Origin: "http://127.0.0.1:4311", "x-mtg-tool-write-token": health.writeToken };
  const created = await page.request.post("/api/decks", { headers, data: { title: `Keys ${randomUUID()}` } });
  expect(created.ok(), await created.text()).toBe(true);
  const { document, catalogReview } = await created.json();
  const entries = [1, 2, 3].map((index) => ({
    board: "mainboard",
    entryId: randomUUID(),
    name: `Fixture Art 0${index}`,
    quantity: index === 1 ? 2 : 1,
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
  await page.route("**/api/decks/*/versions/*/facts", async (route) => {
    // A fetch still in flight when the test ends is disposed; that is not a failure.
    const response = await route.fetch().catch(() => null);
    const body: DeckEntryCatalogFactsResponse | null = await response?.json().catch(() => null);
    if (!response || !body) return;
    body.facts = body.facts.map((fact) => ({
      ...fact,
      type: { state: "known", value: "Creature" },
      manaValue: { state: "known", value: 2 },
      colors: { state: "known", value: ["G"] },
    }));
    await route.fulfill({ response, json: body });
  });
  return document.deckId as string;
}

const saved = async (page: Page, deckId: string) => {
  const { version } = (await (await page.request.get(`/api/decks/${deckId}`)).json()).document;
  return {
    revision: version.revision as number,
    quantities: Object.fromEntries(
      version.entries.map((e: { name: string; quantity: number }) => [e.name, e.quantity]),
    ),
  };
};
const card = (page: Page, name: string) =>
  page.locator("[data-entry-id]").filter({ has: page.getByRole("button", { name: new RegExp(`^(View )?${name}`) }) });
const focusCard = (page: Page, name: string) => card(page, name).locator("button").first().focus();
const sheet = (page: Page) => page.getByRole("dialog", { name: "Keyboard shortcuts" });
const bodyFocused = (page: Page) => page.evaluate(() => document.activeElement === document.body);

async function open(page: Page) {
  const deckId = await seedDeck(page);
  await page.goto(`/#decks/${deckId}`);
  await page.getByRole("button", { name: "Build mode", exact: true }).click();
  await expect(card(page, "Fixture Art 03")).toBeVisible();
  return { deckId, before: await saved(page, deckId) };
}

test("build-mode keys + - and R each edit the draft, Save writes one revision, and Undo reverses @mobile", async ({
  page,
}) => {
  const { deckId, before } = await open(page);
  const undo = page.getByRole("button", { name: "Undo deck change" });

  await focusCard(page, "Fixture Art 01");
  await page.keyboard.press("+");
  expect((await saved(page, deckId)).revision).toBe(before.revision);
  await saveBuildDraft(page);
  await expect.poll(async () => saved(page, deckId)).toMatchObject({ revision: before.revision + 1 });
  expect((await saved(page, deckId)).quantities["Fixture Art 01"]).toBe(3);
  await undo.click();
  await saveBuildDraft(page);
  await expect.poll(async () => (await saved(page, deckId)).quantities["Fixture Art 01"]).toBe(2);

  await focusCard(page, "Fixture Art 01");
  await page.keyboard.press("-");
  await saveBuildDraft(page);
  await expect.poll(async () => (await saved(page, deckId)).quantities["Fixture Art 01"]).toBe(1);
  await undo.click();
  await saveBuildDraft(page);
  await expect.poll(async () => (await saved(page, deckId)).quantities["Fixture Art 01"]).toBe(2);

  // "-" at one copy never removes.
  const beforeMinus = await saved(page, deckId);
  await focusCard(page, "Fixture Art 02");
  await page.keyboard.press("-");
  await page.waitForTimeout(1500);
  expect(await saved(page, deckId)).toEqual(beforeMinus);
  await expect(card(page, "Fixture Art 02")).toBeVisible();

  await page.keyboard.press("r");
  await expect(card(page, "Fixture Art 02")).toHaveCount(0);
  await saveBuildDraft(page);
  await expect.poll(async () => (await saved(page, deckId)).quantities).not.toHaveProperty("Fixture Art 02");
  expect(await bodyFocused(page)).toBe(false);
  await expect(page.locator(":focus")).toBeVisible();
  await undo.click();
  await saveBuildDraft(page);
  await expect.poll(async () => (await saved(page, deckId)).quantities).toHaveProperty("Fixture Art 02");
});

test("build-mode keys also work in Columns view @mobile", async ({ page }) => {
  const { deckId } = await open(page);
  await page.getByRole("combobox", { name: "View" }).selectOption("columns");
  await focusCard(page, "Fixture Art 01");
  await page.keyboard.press("+");
  await saveBuildDraft(page);
  await expect.poll(async () => (await saved(page, deckId)).quantities["Fixture Art 01"]).toBe(3);
});

test("build-mode keys do nothing without a card, in fields, dialogs, with modifiers, repeat or composition @mobile", async ({
  page,
}) => {
  const { deckId, before } = await open(page);
  const unchanged = async () => {
    await page.waitForTimeout(1500);
    expect(await saved(page, deckId)).toEqual(before);
  };

  await page.locator("body").click({ position: { x: 1, y: 1 } });
  await page.keyboard.press("+");
  await page.keyboard.press("r");
  await expect(sheet(page)).toBeHidden();

  await page.getByPlaceholder("Add cards", { exact: true }).focus();
  await page.keyboard.type("r+-?");
  await expect(sheet(page)).toBeHidden();
  await page.getByPlaceholder("Add cards", { exact: true }).blur(); // closes the floating suggestions

  const button = card(page, "Fixture Art 01").locator("button").first();
  for (const init of [{ ctrlKey: true }, { altKey: true }, { metaKey: true }, { repeat: true }, { isComposing: true }])
    for (const key of ["+", "-", "r", "?"])
      await button.dispatchEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  await expect(sheet(page)).toBeHidden();

  await page.getByRole("button", { name: "Keyboard shortcuts", exact: true }).click();
  await expect(sheet(page)).toBeVisible();
  await page.keyboard.press("r");
  await page.keyboard.press("+");
  await expect(sheet(page)).toBeVisible();
  await unchanged();
});

test("build-mode keys sheet opens from ? and the button, and Escape returns focus without clearing chart focus @mobile", async ({
  page,
}) => {
  await open(page);
  const opener = page.getByRole("button", { name: "Keyboard shortcuts", exact: true });
  await opener.click();
  await expect(sheet(page)).toBeVisible();
  await expect(sheet(page)).toContainText("Remove the focused card from the deck");
  await page.keyboard.press("Escape");
  await expect(sheet(page)).toBeHidden();
  await expect(opener).toBeFocused();

  await focusCard(page, "Fixture Art 01");
  await page.keyboard.press("?");
  await expect(sheet(page)).toBeVisible();

  // Escape inside the sheet closes only the sheet.
  await page.keyboard.press("Escape");
  await expect(sheet(page)).toBeHidden();
  await expect(card(page, "Fixture Art 01").locator("button").first()).toBeFocused();

  await page
    .getByRole("region", { name: "Stats", exact: true })
    .getByRole("button", { name: /^Mana value 2/ })
    .click();
  const focusBar = page.getByRole("region", { name: "Chart focus" });
  await expect(focusBar).toBeVisible();
  await opener.click();
  await page.keyboard.press("Escape");
  await expect(sheet(page)).toBeHidden();
  await expect(focusBar).toBeVisible();
  await opener.focus();
  await page.keyboard.press("Escape");
  await expect(focusBar).toBeHidden();
});

test("build-mode keys sheet fits 390 px, scrolls inside and is axe-clean @mobile", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 600 });
  await open(page);
  await page.getByRole("button", { name: "Keyboard shortcuts", exact: true }).click();
  await expect(sheet(page)).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(await sheet(page).evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
  expect(await sheet(page).evaluate((node) => node.getBoundingClientRect().bottom <= window.innerHeight)).toBe(true);
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
});
