import { randomUUID } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { clickBuildSave, saveBuildDraft } from "./deck-actions-helpers.js";

async function seedDeck(page: Page) {
  const health = await (await page.request.get("/api/health")).json();
  const headers = { Origin: "http://127.0.0.1:4311", "x-mtg-tool-write-token": health.writeToken };
  const created = await page.request.post("/api/decks", { headers, data: { title: `Select ${randomUUID()}` } });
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
          entries: [1, 2, 3].map((index) => ({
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
          })),
        },
      },
    },
  });
  expect(saved.ok(), await saved.text()).toBe(true);
  return document.deckId as string;
}

const savedVersion = async (page: Page, deckId: string) =>
  (await (await page.request.get(`/api/decks/${deckId}`)).json()).document.version;
const field = (scope: Page | Locator, text: string) =>
  scope
    .locator("label")
    .filter({ hasText: new RegExp(`^${text}`) })
    .locator("select");
const select = (page: Page) => page.getByRole("button", { name: "Select", exact: true });
const bar = (page: Page) => page.getByRole("region", { name: "Selection actions" });
const box = (page: Page, name: string) => page.getByRole("checkbox", { name: `Select ${name}`, exact: true });

async function open(page: Page) {
  const deckId = await seedDeck(page);
  const before = await savedVersion(page, deckId);
  await page.goto(`/#decks/${deckId}`);
  await page.getByRole("button", { name: "Build mode", exact: true }).click();
  await select(page).click();
  return { deckId, before };
}

test("build-mode multi-select moves several cards as one revision and one Undo @mobile", async ({ page }) => {
  const { deckId, before } = await open(page);
  await expect(bar(page)).toContainText("0 cards selected");
  await expect(bar(page).getByRole("button", { name: "Apply" })).toBeDisabled();
  await box(page, "Fixture Art 01").check();
  await page.getByRole("button", { name: /^View Fixture Art 02 card details/ }).focus();
  await page.keyboard.press("Space");
  await expect(box(page, "Fixture Art 02")).toBeChecked();
  await expect(bar(page)).toContainText("2 cards selected");
  // Selection survives a view change.
  await field(page, "View").selectOption("list");
  await expect(box(page, "Fixture Art 01")).toBeChecked();
  await field(bar(page), "Board").selectOption("sideboard");
  await bar(page).getByRole("button", { name: "Apply" }).click();
  await expect(page.getByRole("region", { name: "Sideboard", exact: true })).toContainText("Fixture Art 02");
  await expect(bar(page)).toContainText("0 cards selected");
  expect((await savedVersion(page, deckId)).revision).toBe(before.revision);
  await saveBuildDraft(page);
  await expect.poll(async () => (await savedVersion(page, deckId)).revision).toBe(before.revision + 1);
  const moved = await savedVersion(page, deckId);
  expect(
    Object.fromEntries(moved.entries.map((entry: { name: string; board: string }) => [entry.name, entry.board])),
  ).toEqual({
    "Fixture Art 01": "sideboard",
    "Fixture Art 02": "sideboard",
    "Fixture Art 03": "mainboard",
  });

  await page.getByRole("button", { name: "Undo deck change" }).click();
  await saveBuildDraft(page);
  await expect.poll(async () => (await savedVersion(page, deckId)).entries).toEqual(before.entries);
  await expect(page.getByRole("region", { name: "Mainboard", exact: true })).toContainText("Fixture Art 02");
});

test("build-mode multi-select removes several cards in List and Columns, Escape leaves @mobile", async ({ page }) => {
  const { deckId, before } = await open(page);
  for (const view of ["List", "Columns"]) {
    await field(page, "View").selectOption({ label: view });
    await expect(box(page, "Fixture Art 03")).toBeVisible();
  }
  await field(page, "View").selectOption({ label: "List" });
  await box(page, "Fixture Art 01").check();
  await box(page, "Fixture Art 03").check();
  await field(bar(page), "Action").selectOption("remove");
  await bar(page).getByRole("button", { name: "Apply" }).click();
  await expect(box(page, "Fixture Art 01")).toBeHidden();
  await saveBuildDraft(page);
  await expect.poll(async () => (await savedVersion(page, deckId)).revision).toBe(before.revision + 1);
  expect((await savedVersion(page, deckId)).entries.map((entry: { name: string }) => entry.name)).toEqual([
    "Fixture Art 02",
  ]);
  await page.getByRole("button", { name: "Undo deck change" }).click();
  await saveBuildDraft(page);
  await expect.poll(async () => (await savedVersion(page, deckId)).entries).toEqual(before.entries);

  await box(page, "Fixture Art 02").check();
  await page.keyboard.press("Escape");
  await expect(bar(page)).toBeHidden();
  await expect(select(page)).toBeFocused();
  await expect(select(page)).toHaveAttribute("aria-pressed", "false");
});

test("build-mode multi-select keeps the draft when the save fails and fits a narrow viewport @mobile", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { deckId, before } = await open(page);
  await page.route(`**/api/decks/${deckId}/versions`, (route) =>
    route.request().method() === "POST"
      ? route.fulfill({ status: 500, json: { error: "Fixture selection save failure" } })
      : route.continue(),
  );
  await box(page, "Fixture Art 01").check();
  await box(page, "Fixture Art 02").check();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect((await new AxeBuilder({ page }).include(".build-workspace").analyze()).violations).toEqual([]);
  await field(bar(page), "Board").selectOption("sideboard");
  await bar(page).getByRole("button", { name: "Apply" }).click();
  await clickBuildSave(page);
  await expect(page.locator(".deck-save-failure")).toContainText("Fixture selection save failure");
  expect((await savedVersion(page, deckId)).entries).toEqual(before.entries);
});

test("normal deck view multi-select moves cards in one autosave and one Undo restores them @mobile", async ({
  page,
}) => {
  const deckId = await seedDeck(page);
  const before = await savedVersion(page, deckId);
  await page.goto(`/#decks/${deckId}`);
  await select(page).click();
  await expect(bar(page)).toContainText("0 cards selected");
  await box(page, "Fixture Art 01").check();
  await page
    .locator(".deck-entry-row")
    .filter({ hasText: "Fixture Art 02" })
    .locator(".deck-entry-name--button")
    .focus();
  await page.keyboard.press("Space");
  await expect(box(page, "Fixture Art 02")).toBeChecked();
  await expect(bar(page)).toContainText("2 cards selected");
  // Selection survives a view change in the normal view too.
  await page.getByRole("button", { name: "Columns", exact: true }).click();
  await expect(box(page, "Fixture Art 01")).toBeChecked();
  await field(bar(page), "Board").selectOption("sideboard");
  await bar(page).getByRole("button", { name: "Apply" }).click();
  await expect.poll(async () => (await savedVersion(page, deckId)).revision).toBe(before.revision + 1);
  const moved = await savedVersion(page, deckId);
  expect(
    Object.fromEntries(moved.entries.map((entry: { name: string; board: string }) => [entry.name, entry.board])),
  ).toEqual({
    "Fixture Art 01": "sideboard",
    "Fixture Art 02": "sideboard",
    "Fixture Art 03": "mainboard",
  });
  await expect(bar(page)).toContainText("0 cards selected");

  await page.getByRole("button", { name: "Undo deck change" }).click();
  await expect.poll(async () => (await savedVersion(page, deckId)).entries).toEqual(before.entries);
  await page.keyboard.press("Escape");
  await expect(bar(page)).toBeHidden();
  await expect(select(page)).toBeFocused();
  await expect(select(page)).toHaveAttribute("aria-pressed", "false");
});
