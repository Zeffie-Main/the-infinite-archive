import { randomUUID } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { activateQuantity, openEditableList, settleBuildDraft } from "./deck-actions-helpers.js";

const origin = "http://127.0.0.1:4311";
const artOracleId = "40000000-0000-4000-8000-000000000001";
const artPrintingId = "30000000-0000-4000-8000-000000000001";
const art2OracleId = "40000000-0000-4000-8000-000000000002";
const art2PrintingId = "30000000-0000-4000-8000-000000000002";
const art3OracleId = "40000000-0000-4000-8000-000000000003";
const art3PrintingId = "30000000-0000-4000-8000-000000000003";
const art10OracleId = "40000000-0000-4000-8000-000000000010";
const art10PrintingId = "30000000-0000-4000-8000-000000000010";
const tongueOracleId = "40000000-0000-4000-8000-000000000012";
const tongueEnglishPrintingId = "30000000-0000-4000-8000-000000000012";
const tongueJapanesePrintingId = "30000000-0000-4000-8000-000000000013";
const legendOracleId = "40000000-0000-4000-8000-000000000020";
const legendPrintingId = "30000000-0000-4000-8000-000000000020";
const permissionOracleId = "40000000-0000-4000-8000-000000000021";
const permissionPrintingId = "30000000-0000-4000-8000-000000000021";
const partnerOracleId = "40000000-0000-4000-8000-000000000022";
const partnerPrintingId = "30000000-0000-4000-8000-000000000022";
const zoneOracleId = "40000000-0000-4000-8000-000000000023";
const zonePrintingId = "30000000-0000-4000-8000-000000000023";

type SeedEntry = {
  entryId?: string;
  name: string;
  quantity: number;
  board: "commander" | "mainboard" | "sideboard";
  oracleId: string;
  printingId: string;
};

async function seedDeck(page: Page, title: string, entries: SeedEntry[]) {
  const health = await (await page.request.get("/api/health")).json();
  const headers = { Origin: origin, "x-mtg-tool-write-token": health.writeToken };
  const created = await page.request.post("/api/decks", { headers, data: { title } });
  expect(created.ok(), await created.text()).toBe(true);
  const saved = await created.json();
  if (!entries.length) return saved.document.deckId as string;
  const document = {
    ...saved.document,
    version: {
      ...saved.document.version,
      entries: entries.map((entry) => ({
        entryId: entry.entryId ?? randomUUID(),
        name: entry.name,
        board: entry.board,
        quantity: entry.quantity,
        identity: { state: "known", oracleId: entry.oracleId },
        printing: { state: "printing", printingId: entry.printingId, finish: { state: "exact", value: "nonfoil" } },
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
  return saved.document.deckId as string;
}

const scan = async (page: Page) => {
  // A scan during a fade (such as the deck name in the tab row) reads a contrast nobody sees.
  await page.evaluate(async () => {
    for (let frame = 0; frame < 3; frame += 1) await new Promise(requestAnimationFrame);
    const fades = document.getAnimations().filter((animation) => animation instanceof CSSTransition);
    await Promise.all(fades.map((animation) => animation.finished.catch(() => undefined)));
  });
  return new AxeBuilder({ page }).analyze();
};

const CARD_IMAGE_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="420"><rect width="300" height="420" fill="#244236"/></svg>';

/** Fixture Art 10 has a normal scan but no small scan; the small request must 404 so a hard-coded small fails. */
const NORMAL_ONLY_SMALL_IMAGE = "/api/images/30000000-0000-4000-8000-000000000010/-1/small";

async function mockCardImages(page: Page) {
  await page.route("**/api/images/**", (route) => {
    if (route.request().url().endsWith(NORMAL_ONLY_SMALL_IMAGE)) return route.fulfill({ status: 404, body: "missing" });
    return route.fulfill({ status: 200, contentType: "image/svg+xml", body: CARD_IMAGE_SVG });
  });
}

async function importDeckFile(page: Page, title: string, content: string) {
  const transfer = await page.evaluateHandle(
    ({ title, content }) => {
      const data = new DataTransfer();
      data.items.add(new File([content], `${title}.txt`, { type: "text/plain" }));
      return data;
    },
    { title, content },
  );
  await page.locator(".topbar").dispatchEvent("dragover", { dataTransfer: transfer });
  await page.locator(".deck-file-global-drop").dispatchEvent("drop", { dataTransfer: transfer });
  const dialog = page.getByRole("dialog", { name: "Import into this deck" });
  await expect(dialog.getByRole("status")).toContainText("1 row · 1 copy · 1 matched");
  return dialog;
}

const chip = (page: Page) => page.locator(".deck-undo-toast:not(.deck-action-notice)");

/** Measure app render, not Playwright's click round-trip. */
async function clickAndMeasureChip(page: Page, label: string, expected: string) {
  return page.evaluate(
    ({ label, expected }) =>
      new Promise<number>((resolve, reject) => {
        const button = document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
        if (!button) {
          reject(new Error(`Missing button: ${label}`));
          return;
        }
        const started = performance.now();
        const observer = new MutationObserver(() => {
          if (document.querySelector(".deck-undo-toast")?.textContent?.includes(expected)) {
            observer.disconnect();
            resolve(performance.now() - started);
          }
        });
        observer.observe(document.body, { childList: true, subtree: true, characterData: true });
        button.click();
        window.setTimeout(() => {
          observer.disconnect();
          reject(new Error(`Undo chip did not name ${expected}`));
        }, 2000);
      }),
    { label, expected },
  );
}

test("deck edits show the named undo chip at once, and a failed save keeps the edit @mobile", async ({
  page,
}, testInfo) => {
  const deckId = await seedDeck(page, `Instant undo ${testInfo.project.name} ${Date.now().toString(36)}`, [
    { name: "Fixture Art 01", quantity: 1, board: "mainboard", oracleId: artOracleId, printingId: artPrintingId },
    {
      name: "Fixture Tongue",
      quantity: 2,
      board: "mainboard",
      oracleId: tongueOracleId,
      printingId: tongueEnglishPrintingId,
    },
  ]);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`/#decks/${deckId}`);
  await openEditableList(page);
  await expect(page.locator(".deck-content")).toBeVisible();

  const artRows = page.locator('section[aria-label="Mainboard"] .deck-entry-row').filter({ hasText: "Fixture Art 01" });
  await expect(artRows).toHaveCount(1);
  const chipElapsedMs = await clickAndMeasureChip(
    page,
    "Decrease Fixture Art 01 quantity and remove it from the deck",
    "Removed Fixture Art 01",
  );
  expect(chipElapsedMs).toBeLessThan(150);
  await expect(chip(page)).toContainText("Removed Fixture Art 01");
  await expect(artRows).toHaveCount(0);

  // The edit is still pending; Undo applies its exact inverse immediately.
  await page.getByRole("button", { name: "Undo deck change" }).click();
  await expect(artRows).toHaveCount(1);
  await expect(chip(page)).toContainText("Undid Removed Fixture Art 01");
  await expect(page.locator(".deck-save-state")).toHaveText("All changes saved", { timeout: 10000 });

  const search = page.getByRole("searchbox", { name: "Search cards to add" });
  await search.fill("Fixture Art 02");
  await page
    .getByRole("group", { name: "Card search results" })
    .getByRole("button", { name: "Fixture Art 02", exact: true })
    .click();
  await expect(chip(page)).toContainText("Added Fixture Art 02 to Mainboard");
  await expect(
    page.locator('section[aria-label="Mainboard"] .deck-entry-row').filter({ hasText: "Fixture Art 02" }),
  ).toHaveCount(1);

  const tongueRow = page
    .locator('section[aria-label="Mainboard"] .deck-entry-row')
    .filter({ hasText: "Fixture Tongue" });
  await tongueRow.hover();
  await tongueRow.getByRole("button", { name: "Increase Fixture Tongue quantity" }).click();
  await expect(chip(page)).toContainText("Changed Fixture Tongue quantity to 3");
  await expect(page.locator(".deck-save-state")).toHaveText("All changes saved", { timeout: 10000 });
  await expect(page.getByRole("button", { name: "Redo deck change" })).toBeDisabled();

  // A failed write keeps the edit visible and offers Retry instead of silently dropping it.
  await page.route(/\/api\/decks\/[^/]+\/versions$/, (route) =>
    route.request().method() === "POST"
      ? route.fulfill({ status: 500, json: { error: "Fixture save failure" } })
      : route.continue(),
  );
  await tongueRow.getByRole("button", { name: "Increase Fixture Tongue quantity" }).click();
  await expect(chip(page)).toContainText("Changed Fixture Tongue quantity to 4");
  const failure = page.locator(".deck-save-failure");
  await expect(failure).toContainText("Fixture save failure");
  await expect(failure).toContainText("Your edits are still here.");
  await expect(tongueRow.locator(".deck-entry-live-quantity")).toHaveText("4");
  await expect(chip(page)).toContainText("Changed Fixture Tongue quantity to 4");
  const undoButton = page.getByRole("button", { name: "Undo deck change" });
  await expect(undoButton).toHaveAttribute("aria-disabled", "true");
  await expect(undoButton).toHaveAttribute("aria-describedby", "deck-undo-failed-reason");
  await expect(page.locator("#deck-undo-failed-reason")).toHaveText("Retry or discard the failed save first.");
  await undoButton.dispatchEvent("click");
  await expect(page.locator(".deck-message")).toContainText("Retry or discard the failed save first.");
  await page.unrouteAll({ behavior: "wait" });
  await failure.getByRole("button", { name: "Retry" }).click();
  await expect(page.locator(".deck-save-state")).toHaveText("All changes saved", { timeout: 10000 });
  await expect(tongueRow.locator(".deck-entry-live-quantity")).toHaveText("4");
  await expect(undoButton).not.toHaveAttribute("aria-disabled", "true");

  // 390 px: the chip stays bottom-left, the board does not overflow, and axe stays clean.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/#decks/${deckId}`);
  await openEditableList(page);
  await expect(page.locator(".deck-content")).toBeVisible();
  const narrowRow = page
    .locator('section[aria-label="Mainboard"] .deck-entry-row')
    .filter({ hasText: "Fixture Art 02" });
  const narrowDecrease = narrowRow.getByRole("button", {
    name: "Decrease Fixture Art 02 quantity and remove it from the deck",
  });
  await narrowDecrease.focus();
  await narrowDecrease.press("Enter");
  await expect(chip(page)).toContainText("Removed Fixture Art 02");
  // Scan after the write settles: the intentionally dimmed stale validation line is not a stable page state.
  await expect(page.locator(".deck-save-state")).toHaveText("All changes saved", { timeout: 10000 });
  const box = await chip(page).boundingBox();
  expect(box).not.toBeNull();
  expect(box!.x).toBeLessThan(24);
  expect(box!.y + box!.height).toBeGreaterThan(844 - 80);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
  // The deck name fades into the tab bar on scroll; a scan during the fade reads a contrast nobody sees.
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.evaluate(() =>
    Promise.all(document.getAnimations().map((animation) => animation.finished.catch(() => undefined))),
  );
  expect((await scan(page)).violations).toEqual([]);
  await testInfo.attach("undo-chip-timings", {
    body: JSON.stringify({ chipElapsedMs }),
    contentType: "application/json",
  });
});

test("adding a searched card already in the deck raises its quantity and Undo restores it", async ({
  page,
}, testInfo) => {
  const deckId = await seedDeck(page, `Duplicate add ${testInfo.project.name} ${Date.now().toString(36)}`, []);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`/#decks/${deckId}`);
  await openEditableList(page);
  const search = page.getByRole("searchbox", { name: "Search cards to add" });
  const result = page
    .getByRole("group", { name: "Card search results" })
    .getByRole("button", { name: "Fixture Art 02", exact: true });
  const rows = page.locator('section[aria-label="Mainboard"] .deck-entry-row').filter({ hasText: "Fixture Art 02" });

  await search.fill("Fixture Art 02");
  await result.click();
  await expect(chip(page)).toContainText("Added Fixture Art 02 to Mainboard");
  await expect(rows).toHaveCount(1);
  await expect(rows.locator(".deck-entry-live-quantity")).toHaveText("1");

  await search.fill("Fixture Art 02");
  await result.click();
  await expect(rows).toHaveCount(1);
  await expect(rows.locator(".deck-entry-live-quantity")).toHaveText("2");
  await expect(chip(page)).toContainText("Fixture Art 02 already exists, increased its quantity by 1");

  await page.getByRole("button", { name: "Undo deck change" }).click();
  await expect(rows).toHaveCount(1);
  await expect(rows.locator(".deck-entry-live-quantity")).toHaveText("1");
});

test("unchanged rows keep art and set symbols while a saved version's facts load", async ({ page }) => {
  const deckId = await seedDeck(page, `Facts flash ${Date.now().toString(36)}`, [
    { name: "Fixture Art 01", quantity: 1, board: "mainboard", oracleId: artOracleId, printingId: artPrintingId },
    { name: "Fixture Art 02", quantity: 1, board: "mainboard", oracleId: art2OracleId, printingId: art2PrintingId },
  ]);
  await mockCardImages(page);
  let factsDelayMs = 0;
  await page.route("**/api/decks/*/versions/*/facts", async (route) => {
    if (factsDelayMs) await new Promise((resolve) => setTimeout(resolve, factsDelayMs));
    await route.continue();
  });
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`/#decks/${deckId}`);
  await openEditableList(page);
  const row = (name: string) =>
    page.locator('section[aria-label="Mainboard"] .deck-entry-row').filter({ hasText: name });
  const art = (name: string) => row(name).locator(".deck-entry-thumbnail img");
  const setSymbol = (name: string) => row(name).locator('[aria-label^="ART set symbol"]');
  await expect(art("Fixture Art 01")).toHaveCount(1);
  await expect(art("Fixture Art 02")).toHaveCount(1);
  await expect(setSymbol("Fixture Art 01")).toHaveCount(1);
  await expect(setSymbol("Fixture Art 02")).toHaveCount(1);

  factsDelayMs = 2500;
  const saved = page.waitForResponse(
    (response) => response.request().method() === "POST" && /\/api\/decks\/[^/]+\/versions$/.test(response.url()),
  );
  await activateQuantity(row("Fixture Art 02").getByRole("button", { name: "Increase Fixture Art 02 quantity" }));
  await saved;
  // The new version's facts are still in flight; every unchanged row keeps its facts.
  await expect(art("Fixture Art 01")).toHaveCount(1);
  await expect(art("Fixture Art 02")).toHaveCount(1);
  await expect(setSymbol("Fixture Art 01")).toHaveCount(1);
  await expect(setSymbol("Fixture Art 02")).toHaveCount(1);
});

test("two removals in one save batch undo only the named card", async ({ page }, testInfo) => {
  const deckId = await seedDeck(page, `Batch undo ${testInfo.project.name} ${Date.now().toString(36)}`, [
    { name: "Fixture Art 01", quantity: 1, board: "mainboard", oracleId: artOracleId, printingId: artPrintingId },
    { name: "Fixture Art 02", quantity: 1, board: "mainboard", oracleId: art2OracleId, printingId: art2PrintingId },
  ]);
  await page.goto(`/#decks/${deckId}`);
  await openEditableList(page);
  await expect(page.locator(".deck-content")).toBeVisible();
  const rows = page.locator('section[aria-label="Mainboard"] .deck-entry-row');
  const row = (name: string) => rows.filter({ hasText: name });

  // Both clicks happen inside one debounce window and save as one revision.
  await page.evaluate(() => {
    for (const name of ["Fixture Art 01", "Fixture Art 02"])
      document
        .querySelector<HTMLButtonElement>(`button[aria-label="Decrease ${name} quantity and remove it from the deck"]`)
        ?.click();
  });
  await expect(chip(page)).toContainText("Removed Fixture Art 02");
  await expect(rows).toHaveCount(0);
  await expect(page.locator(".deck-save-state")).toHaveText("All changes saved", { timeout: 10000 });
  await expect(chip(page)).toContainText("Removed Fixture Art 02");

  // Undo reverses exactly the named edit, not the whole batched revision.
  await page.getByRole("button", { name: "Undo deck change" }).click();
  await expect(row("Fixture Art 02")).toHaveCount(1);
  await expect(row("Fixture Art 01")).toHaveCount(0);
  await expect(chip(page)).toContainText("Undid Removed Fixture Art 02");
  await expect(page.locator(".deck-save-state")).toHaveText("All changes saved", { timeout: 10000 });

  await page.getByRole("button", { name: "Undo deck change" }).click();
  await expect(row("Fixture Art 01")).toHaveCount(1);
  await expect(row("Fixture Art 02")).toHaveCount(1);
});

test("a slow earlier save does not clear the newer edit's undo chip", async ({ page }, testInfo) => {
  const deckId = await seedDeck(page, `Slow undo ${testInfo.project.name} ${Date.now().toString(36)}`, [
    { name: "Fixture Art 01", quantity: 1, board: "mainboard", oracleId: artOracleId, printingId: artPrintingId },
    { name: "Fixture Art 02", quantity: 1, board: "mainboard", oracleId: art2OracleId, printingId: art2PrintingId },
  ]);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let held = false;
  await page.route(/\/api\/decks\/[^/]+\/versions$/, async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    if (!held) {
      held = true;
      await gate;
    }
    return route.continue();
  });
  await page.goto(`/#decks/${deckId}`);
  await openEditableList(page);
  await expect(page.locator(".deck-content")).toBeVisible();
  const rows = page.locator('section[aria-label="Mainboard"] .deck-entry-row');
  const row = (name: string) => rows.filter({ hasText: name });

  await activateQuantity(row("Fixture Art 01").getByRole("button", { name: "Increase Fixture Art 01 quantity" }));
  await expect.poll(() => held).toBe(true);
  await activateQuantity(row("Fixture Art 02").getByRole("button", { name: "Increase Fixture Art 02 quantity" }));
  await expect(chip(page)).toContainText("Changed Fixture Art 02 quantity to 2");
  release();
  await expect(page.locator(".deck-save-state")).toHaveText("All changes saved", { timeout: 15000 });
  await expect(chip(page)).toContainText("Changed Fixture Art 02 quantity to 2");
  await expect(chip(page)).not.toContainText("Changed Fixture Art 01 quantity to 2");

  await page.getByRole("button", { name: "Undo deck change" }).click();
  await expect(row("Fixture Art 01").locator(".deck-entry-live-quantity")).toHaveText("2");
  await expect(row("Fixture Art 02").locator(".deck-entry-live-quantity")).toHaveText("1");
  await expect(chip(page)).toContainText("Undid Changed Fixture Art 02 quantity to 2");
  await page.unrouteAll({ behavior: "wait" });
});

test("the undo window expires from the click even while the save is still held", async ({ page }, testInfo) => {
  const deckId = await seedDeck(page, `Undo window ${testInfo.project.name} ${Date.now().toString(36)}`, [
    { name: "Fixture Art 01", quantity: 1, board: "mainboard", oracleId: artOracleId, printingId: artPrintingId },
    { name: "Fixture Art 02", quantity: 1, board: "mainboard", oracleId: art2OracleId, printingId: art2PrintingId },
  ]);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let held = false;
  await page.clock.install();
  await page.route(/\/api\/decks\/[^/]+\/versions$/, async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    held = true;
    await gate;
    return route.continue();
  });
  await page.goto(`/#decks/${deckId}`);
  await openEditableList(page);
  await expect(page.locator(".deck-content")).toBeVisible();
  await activateQuantity(
    page
      .locator('section[aria-label="Mainboard"] .deck-entry-row')
      .filter({ hasText: "Fixture Art 01" })
      .getByRole("button", { name: "Decrease Fixture Art 01 quantity and remove it from the deck" }),
  );
  await expect(chip(page)).toContainText("Removed Fixture Art 01");
  // The helper's Save timer starts the held save; wait for it before moving the clock.
  await expect.poll(() => held).toBe(true);
  await page.clock.fastForward(9_000);
  await expect(chip(page)).toBeVisible();
  await expect.poll(() => held).toBe(true);
  await page.clock.fastForward(2_000);
  await expect(chip(page)).toHaveCount(0);
  release();
  await expect(page.locator(".deck-save-state")).toHaveText("All changes saved", { timeout: 10000 });
  await expect(chip(page)).toHaveCount(0);
  await page.unrouteAll({ behavior: "wait" });
});

test("a Build-mode draft toast closes after 10 s, restarts for a new change and dismisses on a click @mobile", async ({
  page,
}, testInfo) => {
  const deckId = await seedDeck(page, `Build toast ${testInfo.project.name} ${Date.now().toString(36)}`, [
    { name: "Fixture Art 01", quantity: 1, board: "mainboard", oracleId: artOracleId, printingId: artPrintingId },
    { name: "Fixture Art 02", quantity: 1, board: "mainboard", oracleId: art2OracleId, printingId: art2PrintingId },
  ]);
  await page.clock.install();
  await page.goto(`/#decks/${deckId}`);
  // No autoSave: a Build-mode draft stays unsaved, which is where the toast used to stay forever.
  await openEditableList(page, { autoSave: false });
  await expect(page.locator(".deck-content")).toBeVisible();

  const increase = page
    .locator('section[aria-label="Mainboard"] .deck-entry-row')
    .filter({ hasText: "Fixture Art 01" })
    .getByRole("button", { name: "Increase Fixture Art 01 quantity" });
  await activateQuantity(increase);
  await expect(chip(page)).toContainText("Changed Fixture Art 01 quantity to 2");
  // Focus on a toast button never holds the 10 s window open.
  await page.getByRole("button", { name: "Undo deck change" }).focus();
  await page.clock.fastForward(9_000);
  await expect(chip(page)).toBeVisible();
  await page.clock.fastForward(1_500);
  await expect(chip(page)).toHaveCount(0);

  // A new change restarts the full 10 s from that click.
  await activateQuantity(increase);
  await expect(chip(page)).toContainText("Changed Fixture Art 01 quantity to 3");
  await page.clock.fastForward(9_000);
  await expect(chip(page)).toBeVisible();
  await page.clock.fastForward(1_500);
  await expect(chip(page)).toHaveCount(0);

  // Manual dismiss still closes the latest toast.
  await activateQuantity(increase);
  await expect(chip(page)).toContainText("Changed Fixture Art 01 quantity to 4");
  await chip(page).click({ position: { x: 5, y: 5 } });
  await expect(chip(page)).toHaveCount(0);
});

test("rename, add, rename, Undo twice and Redo twice follow one ordered history", async ({ page }, testInfo) => {
  const startTitle = `History order ${testInfo.project.name} ${Date.now().toString(36)}`;
  const deckId = await seedDeck(page, startTitle, []);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`/#decks/${deckId}`);
  await openEditableList(page);
  await expect(page.locator(".deck-content")).toBeVisible();
  const rename = async (title: string) => {
    await page.getByRole("button", { name: "Edit deck name" }).click();
    const input = page.getByRole("textbox", { name: "Deck name" });
    await input.fill(title);
    await input.press("Enter");
    await expect(page.getByRole("heading", { name: title, exact: true })).toBeVisible();
    await expect(page.locator(".deck-save-state")).toHaveText("All changes saved", { timeout: 10000 });
  };
  const added = page.locator('section[aria-label="Mainboard"] .deck-entry-row').filter({ hasText: "Fixture Art 01" });

  await rename("History middle");
  await page.getByRole("searchbox", { name: "Search cards to add" }).fill("Fixture Art 01");
  await page
    .getByRole("group", { name: "Card search results" })
    .getByRole("button", { name: "Fixture Art 01", exact: true })
    .click();
  await expect(added).toHaveCount(1);
  await expect(page.locator(".deck-save-state")).toHaveText("All changes saved", { timeout: 10000 });
  await rename("History final");

  // The second Undo reverses the add, not the version before the first rename.
  await page.getByRole("button", { name: "Undo deck change" }).click();
  await expect(page.getByRole("heading", { name: "History middle", exact: true })).toBeVisible();
  await expect(added).toHaveCount(1);
  await expect(page.locator(".deck-save-state")).toHaveText("All changes saved", { timeout: 10000 });
  await page.getByRole("button", { name: "Undo deck change" }).click();
  await expect(page.getByRole("heading", { name: "History middle", exact: true })).toBeVisible();
  await expect(added).toHaveCount(0);
  await expect(page.locator(".deck-save-state")).toHaveText("All changes saved", { timeout: 10000 });

  await page.getByRole("button", { name: "Redo deck change" }).click();
  await expect(added).toHaveCount(1);
  await expect(page.getByRole("heading", { name: "History middle", exact: true })).toBeVisible();
  await expect(page.locator(".deck-save-state")).toHaveText("All changes saved", { timeout: 10000 });
  await page.getByRole("button", { name: "Redo deck change" }).click();
  await expect(page.getByRole("heading", { name: "History final", exact: true })).toBeVisible();
  await expect(added).toHaveCount(1);
});

test("import step undo keeps the renamed and restored history coherent", async ({ page }, testInfo) => {
  const startTitle = `Import undo ${testInfo.project.name} ${Date.now().toString(36)}`;
  const deckId = await seedDeck(page, startTitle, [
    { name: "Fixture Art 01", quantity: 1, board: "mainboard", oracleId: artOracleId, printingId: artPrintingId },
  ]);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`/#decks/${deckId}`);
  await openEditableList(page);
  await expect(page.locator(".deck-content")).toBeVisible();
  const art1 = page.locator('section[aria-label="Mainboard"] .deck-entry-row').filter({ hasText: "Fixture Art 01" });
  await activateQuantity(art1.getByRole("button", { name: "Increase Fixture Art 01 quantity" }));
  await expect(art1.locator(".deck-entry-live-quantity")).toHaveText("2");
  await expect(page.locator(".deck-save-state")).toHaveText("All changes saved", { timeout: 10000 });

  // The import writes its own revision; the idle construction buffer must not be reused.
  const dialog = await importDeckFile(page, "Import into deck", "1 Fixture Art 02");
  await expect(dialog.getByLabel("Import as")).toHaveCount(0);
  await dialog.getByRole("button", { name: "Add cards" }).click();
  await expect(dialog).toHaveCount(0);
  const art2 = page.locator('section[aria-label="Mainboard"] .deck-entry-row').filter({ hasText: "Fixture Art 02" });
  await expect(art2).toHaveCount(1);
  await expect(chip(page)).toContainText("Imported cards into the deck.");

  await page.getByRole("button", { name: "Undo deck change" }).click();
  await expect(art1).toHaveCount(1);
  await expect(art1.locator(".deck-entry-live-quantity")).toHaveText("2");
  await expect(art2).toHaveCount(0);
  await expect(page.locator(".deck-save-state")).toHaveText("All changes saved", { timeout: 10000 });

  // Rename and Restore must work after the import/undo without a 409 or a stale-head refusal.
  await page.getByRole("button", { name: "Edit deck name" }).click();
  const titleInput = page.getByRole("textbox", { name: "Deck name" });
  await titleInput.fill("After import rename");
  await titleInput.press("Enter");
  await expect(page.getByRole("heading", { name: "After import rename", exact: true })).toBeVisible();
  await expect(page.locator(".deck-save-state")).toHaveText("All changes saved", { timeout: 10000 });
  await expect(page.locator(".deck-message")).toHaveCount(0);

  const history = page.locator("#deck-version-history");
  await page.locator(".deck-history-disclosure summary").click();
  await expect.poll(() => history.locator("option").count()).toBeGreaterThan(1);
  await history.selectOption({ index: (await history.locator("option").count()) - 1 });
  await page.getByRole("button", { name: "Restore this version" }).click();
  await expect(page.locator(".deck-save-state")).toHaveText("All changes saved", { timeout: 10000 });
  await expect(page.locator(".deck-message")).toHaveCount(0);
  await openEditableList(page);
  await expect(chip(page)).toContainText("Restored revision");

  // Undoing the restore returns to the renamed state and leaves the history usable.
  await page.getByRole("button", { name: "Undo deck change" }).click();
  await expect(page.getByRole("heading", { name: "After import rename", exact: true })).toBeVisible();
  await expect(page.locator(".deck-save-state")).toHaveText("All changes saved", { timeout: 10000 });
});

test("switching decks clears the undo history", async ({ page }, testInfo) => {
  const firstTitle = `Switch first ${testInfo.project.name} ${Date.now().toString(36)}`;
  const first = await seedDeck(page, firstTitle, [
    { name: "Fixture Art 01", quantity: 1, board: "mainboard", oracleId: artOracleId, printingId: artPrintingId },
  ]);
  const secondTitle = `Switch second ${testInfo.project.name} ${Date.now().toString(36)}`;
  const second = await seedDeck(page, secondTitle, []);
  await page.goto(`/#decks/${first}`);
  await openEditableList(page);
  await expect(page.locator(".deck-content")).toBeVisible();
  await activateQuantity(
    page
      .locator('section[aria-label="Mainboard"] .deck-entry-row')
      .filter({ hasText: "Fixture Art 01" })
      .getByRole("button", { name: "Increase Fixture Art 01 quantity" }),
  );
  await expect(chip(page)).toContainText("Changed Fixture Art 01 quantity to 2");
  await settleBuildDraft(page); // leaving a dirty draft would ask first
  await page.evaluate((id) => {
    window.location.hash = `#decks/${id}`;
  }, second);
  await expect(page.getByRole("heading", { name: secondTitle, exact: true })).toBeVisible();
  await expect(chip(page)).toHaveCount(0);
  await page.evaluate((id) => {
    window.location.hash = `#decks/${id}`;
  }, first);
  await expect(page.getByRole("heading", { name: firstTitle, exact: true })).toBeVisible();
  await expect(chip(page)).toHaveCount(0);
});

test("a document edit clears redo", async ({ page }, testInfo) => {
  const startTitle = `Redo clear ${testInfo.project.name} ${Date.now().toString(36)}`;
  const deckId = await seedDeck(page, startTitle, [
    { name: "Fixture Art 01", quantity: 1, board: "mainboard", oracleId: artOracleId, printingId: artPrintingId },
  ]);
  await page.goto(`/#decks/${deckId}`);
  await openEditableList(page);
  await expect(page.locator(".deck-content")).toBeVisible();
  const row = page.locator('section[aria-label="Mainboard"] .deck-entry-row').filter({ hasText: "Fixture Art 01" });
  await activateQuantity(row.getByRole("button", { name: "Increase Fixture Art 01 quantity" }));
  await expect(page.locator(".deck-save-state")).toHaveText("All changes saved", { timeout: 10000 });
  await page.getByRole("button", { name: "Undo deck change" }).click();
  await expect(page.getByRole("button", { name: "Redo deck change" })).toBeEnabled();
  await expect(page.locator(".deck-save-state")).toHaveText("All changes saved", { timeout: 10000 });

  await page.getByRole("button", { name: "Edit deck name" }).click();
  const input = page.getByRole("textbox", { name: "Deck name" });
  await input.fill("Redo cleared");
  await input.press("Enter");
  await expect(page.getByRole("heading", { name: "Redo cleared", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Redo deck change" })).toBeDisabled();
  await expect(row.locator(".deck-entry-live-quantity")).toHaveText("1");
});

test("a failed save keeps Undo past the window until Retry succeeds", async ({ page }, testInfo) => {
  const deckId = await seedDeck(page, `Failed keep ${testInfo.project.name} ${Date.now().toString(36)}`, [
    { name: "Fixture Art 01", quantity: 1, board: "mainboard", oracleId: artOracleId, printingId: artPrintingId },
  ]);
  await page.clock.install();
  await page.route(/\/api\/decks\/[^/]+\/versions$/, (route) =>
    route.request().method() === "POST"
      ? route.fulfill({ status: 500, json: { error: "Fixture save failure" } })
      : route.continue(),
  );
  await page.goto(`/#decks/${deckId}`);
  await openEditableList(page);
  await expect(page.locator(".deck-content")).toBeVisible();
  const summary = page.getByRole("region", { name: "Deck validation summary" });
  const row = page.locator('section[aria-label="Mainboard"] .deck-entry-row').filter({ hasText: "Fixture Art 01" });
  await activateQuantity(row.getByRole("button", { name: "Increase Fixture Art 01 quantity" }));
  await page.clock.fastForward(500);
  await expect(page.locator(".deck-save-failure")).toContainText("Fixture save failure");
  await expect(summary).toHaveAttribute("data-stale", "true");
  await expect(summary).toHaveAttribute("aria-busy", "false");
  await expect(chip(page)).toContainText("Changed Fixture Art 01 quantity to 2");
  await page.clock.fastForward(11_000);
  await expect(chip(page)).toContainText("Changed Fixture Art 01 quantity to 2");
  await expect(page.getByRole("button", { name: "Undo deck change" })).toHaveAttribute("aria-disabled", "true");

  await page.unrouteAll({ behavior: "wait" });
  await page.locator(".deck-save-failure").getByRole("button", { name: "Retry" }).click();
  await expect(page.locator(".deck-save-state")).toHaveText("All changes saved", { timeout: 10000 });
  await expect(summary).toHaveAttribute("data-stale", "false");
  await expect(summary).toHaveAttribute("aria-busy", "false");
  await expect(page.getByRole("button", { name: "Undo deck change" })).not.toHaveAttribute("aria-disabled", "true");
  await page.getByRole("button", { name: "Undo deck change" }).click();
  await expect(row.locator(".deck-entry-live-quantity")).toHaveText("1");
});

test("a save keeps the previous validation visible and puts the notice beside the validity line @mobile", async ({
  page,
}, testInfo) => {
  const deckId = await seedDeck(page, `Silent save ${testInfo.project.name} ${Date.now().toString(36)}`, [
    { name: "Fixture Art 01", quantity: 1, board: "mainboard", oracleId: artOracleId, printingId: artPrintingId },
  ]);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`/#decks/${deckId}`);
  await openEditableList(page);
  await expect(page.locator(".deck-content")).toBeVisible();
  const summary = page.getByRole("region", { name: "Deck validation summary" });
  await expect(summary).toBeVisible();
  await expect(summary.locator(".deck-validation-state")).toHaveText("Not legal yet");
  // D127: an unpriced fixture shows no price chip rather than a placeholder.
  await expect(summary.locator(".deck-price-summary")).toHaveCount(0);
  const stateBefore = await summary.locator(".deck-validation-state").innerText();

  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(/\/api\/decks\/[^/]+\/versions$/, async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    await hold;
    return route.continue();
  });
  try {
    await activateQuantity(page.getByRole("button", { name: "Increase Fixture Art 01 quantity" }));
    await expect(page.locator("[data-save-state]")).toHaveAttribute("data-save-state", "saving");
    // The same validation stays on screen while the write is held, marked stale.
    await expect(summary).toBeVisible();
    await expect(summary).toHaveAttribute("data-stale", "true");
    await expect(summary).toHaveAttribute("aria-busy", "true");
    await expect(summary.locator(".deck-validation-state")).toHaveText(stateBefore);
    await expect(summary.locator(".deck-price-summary")).toHaveCount(0);
    await expect(page.getByText("Validation and prices will refresh after these changes are saved.")).toHaveCount(0);
    const notice = summary.locator(".deck-validation-line .deck-save-state");
    await expect(notice).toHaveCount(1);
    await expect(notice).toHaveText("Saving deck changes…");
    // The only save notice on screen is the one after the validation status.
    await expect(page.locator(".deck-save-state")).toHaveCount(1);
    expect(
      await notice.evaluate((element) => {
        const status = element.parentElement?.querySelector(".deck-validation-state");
        return Boolean(status && status.compareDocumentPosition(element) === Node.DOCUMENT_POSITION_FOLLOWING);
      }),
    ).toBe(true);
  } finally {
    release();
  }
  await expect(page.locator("[data-save-state]")).toHaveAttribute("data-save-state", "idle", { timeout: 10000 });
  await expect(summary).toHaveAttribute("data-stale", "false");
  await expect(summary).toHaveAttribute("aria-busy", "false");
  await expect(page.locator(".deck-validation-saved")).toHaveText("All changes saved");
  await expect(page.locator(".deck-validation-saved")).not.toHaveClass(/deck-save-state--announcer/);
  await expect(summary.locator(".deck-validation-state")).toHaveText(stateBefore);
  await expect(summary.locator(".deck-price-summary")).toHaveCount(0);
  expect(await page.getByText("Validation and prices will refresh after these changes are saved.").count()).toBe(0);
  expect((await scan(page)).violations).toEqual([]);
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
  expect((await scan(page)).violations).toEqual([]);
});

test("Change printing requests the normal scan for a face with no small image @mobile", async ({ page }, testInfo) => {
  await mockCardImages(page);
  const deckId = await seedDeck(page, `Normal-only printing ${testInfo.project.name} ${Date.now().toString(36)}`, [
    { name: "Fixture Art 10", quantity: 1, board: "mainboard", oracleId: art10OracleId, printingId: art10PrintingId },
  ]);
  await page.goto(`/#decks/${deckId}`);
  await openEditableList(page);
  await expect(page.locator(".deck-content")).toBeVisible();
  const row = page.locator('section[aria-label="Mainboard"] .deck-entry-row').filter({ hasText: "Fixture Art 10" });
  // The list row asks for the normal scan; a small request would 404 and fall back to the placeholder.
  await expect(row.locator(".deck-entry-thumbnail img")).toHaveAttribute(
    "src",
    `/api/images/${art10PrintingId}/-1/normal`,
  );
  // The card view and the deck printing sheet make the same choice for the same normal-only face.
  await row.locator(".deck-entry-thumbnail-button").click();
  const preview = page.locator("dialog.card-view");
  await expect(preview).toBeVisible();
  await expect(preview.locator(".card-view-art img")).toHaveAttribute(
    "src",
    `/api/images/${art10PrintingId}/-1/normal`,
  );
  await page.keyboard.press("Escape");
  await expect(preview).toBeHidden();
  await row.click({ button: "right" });
  await page
    .getByRole("menu", { name: "Fixture Art 10 actions" })
    .getByRole("menuitem", { name: "Change printing…" })
    .click();
  const dialog = page.getByRole("dialog", { name: "Change printing" });
  await expect(dialog.locator(".deck-printing-sheet-art img").first()).toHaveAttribute(
    "src",
    `/api/images/${art10PrintingId}/-1/normal`,
  );
});

test("Change printing shows the shared art plus Normal/Foil/Etched quantity tile @mobile", async ({
  page,
}, testInfo) => {
  const name = "Fixture Dawn // Fixture Dusk";
  const printingId = "20000000-0000-4000-8000-000000000001";
  const deckId = await seedDeck(page, `Printing finishes ${testInfo.project.name} ${Date.now().toString(36)}`, [
    { name, quantity: 1, board: "mainboard", oracleId: "10000000-0000-4000-8000-000000000001", printingId },
  ]);
  await page.goto(`/#decks/${deckId}`);
  await openEditableList(page);
  const row = page.locator(".deck-entry-row").filter({ hasText: "Fixture Dawn" });
  // #1345: the transform back face has no cost, so the row shows only the front cost.
  await expect(row.locator(".deck-mana-cost")).toHaveAttribute(
    "aria-label",
    "Mana cost {2}{W}: two generic mana; one white mana",
  );
  await row.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Change printing…" }).click();
  const dialog = page.getByRole("dialog", { name: "Change printing" });
  const filter = dialog.getByRole("searchbox");
  await expect(filter).toBeFocused();
  await expect(filter).toHaveAttribute("placeholder", "Set, number, language, finish");
  await filter.fill("tst 001★");
  const tile = dialog.locator(".deck-printing-sheet-card");
  await expect(tile).toHaveCount(1);
  await expect(tile).toContainText("#001★");
  await expect(tile.locator(".deck-printing-sheet-finish strong")).toHaveText(["Regular", "Foil", "Etched"]);
  await expect(tile.getByRole("button", { name: /^(Regular|Foil|Etched|Use .*|.* · Current)$/ })).toHaveCount(0);
  await page.keyboard.press("Tab");
  await expect(dialog.getByRole("button", { name: /Decrease Regular .* quantity/ })).toBeFocused();
  await tile.getByRole("button", { name: /Increase Foil .* quantity/ }).click();
  await expect(tile.getByRole("textbox", { name: /Foil .* quantity/ })).toHaveValue("1");
  await dialog.getByRole("button", { name: "Close printing choices" }).click();
  await expect(page.locator(".deck-save-state")).toHaveText("All changes saved", { timeout: 10000 });
  const saved = await (await page.request.get(`/api/decks/${deckId}`)).json();
  expect(saved.document.version.entries).toHaveLength(2);
  expect(
    saved.document.version.entries.map(
      (entry: { printing: { finish: { value: string } } }) => entry.printing.finish.value,
    ),
  ).toEqual(expect.arrayContaining(["nonfoil", "foil"]));
});
test("Printing picker shares the sticky current-art strip and the language setting in both hosts @mobile", async ({
  page,
}, testInfo) => {
  const deckId = await seedDeck(page, `Printing menu shared ${testInfo.project.name} ${Date.now().toString(36)}`, [
    { name: "Fixture Art 01", quantity: 1, board: "mainboard", oracleId: artOracleId, printingId: artPrintingId },
    {
      name: "Fixture Tongue",
      quantity: 1,
      board: "mainboard",
      oracleId: tongueOracleId,
      printingId: tongueEnglishPrintingId,
    },
  ]);
  await mockCardImages(page);
  await page.route("**/api/cards/printing-picker?*", async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as { variants: Array<Record<string, unknown>> };
    if (new URL(route.request().url()).searchParams.get("oracleId") === artOracleId) {
      const base = body.variants[0]!;
      body.variants.push(
        ...Array.from({ length: 69 }, (_, index) => ({
          ...base,
          printingId: randomUUID(),
          collectorNumber: `Z${index}`,
        })),
      );
    }
    await route.fulfill({ response, json: body });
  });
  await page.goto(`/#decks/${deckId}`);
  await openEditableList(page);
  const board = page.locator('section[aria-label="Mainboard"] .deck-entry-row');
  const artRow = board.filter({ hasText: "Fixture Art 01" });
  const tongueRow = board.filter({ hasText: "Fixture Tongue" });

  // Off by default: the non-current non-English printing is not listed.
  await tongueRow.click({ button: "right" });
  await page
    .getByRole("menu", { name: "Fixture Tongue actions" })
    .getByRole("menuitem", { name: "Change printing…" })
    .click();
  const englishOnly = page.getByRole("dialog", { name: "Change printing" });
  await englishOnly.getByRole("searchbox").fill("ja");
  await expect(englishOnly.locator(".deck-printing-sheet-card")).toHaveCount(0);
  await expect(englishOnly).not.toContainText("#T01");
  await page.keyboard.press("Escape");
  await expect(englishOnly).toHaveCount(0);

  // The current-printing strip is art only and stays at the top of the scrolling list.
  await artRow.click({ button: "right" });
  await page
    .getByRole("menu", { name: "Fixture Art 01 actions" })
    .getByRole("menuitem", { name: "Change printing…" })
    .click();
  const dialog = page.getByRole("dialog", { name: "Change printing" });
  await expect(dialog.locator(".deck-printing-sheet-card")).toHaveCount(60);
  const list = dialog.locator(".deck-printing-sheet-list");
  await list.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  await expect(dialog.locator(".deck-printing-sheet-card")).toHaveCount(70);
  const rightTileText = (await dialog.locator(".deck-printing-sheet-card").first().textContent())!;
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);

  await artRow.hover();
  await artRow.locator(".deck-entry-thumbnail-button").click();
  // The card view lists the same printings, the deck's own one first, a page at a time.
  const preview = page.locator("dialog.card-view");
  await expect(preview).toBeVisible();
  const printings = preview.getByRole("region", { name: "Printings" });
  await expect(printings.locator(".card-view-tile")).toHaveCount(60);
  await expect(printings.locator(".card-view-tile").first().getByRole("button")).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  const firstNumber = (await printings.locator(".card-view-caption span").first().textContent())!;
  expect(firstNumber).toMatch(/^#/);
  expect(rightTileText).toContain(firstNumber);
  await printings.locator(".card-view-tile").last().scrollIntoViewIfNeeded();
  await expect(printings.locator(".card-view-tile")).toHaveCount(70);
  // One explicit button changes the deck; the tiles carry no Use or Current of their own.
  await expect(preview.getByRole("button", { name: /^(Use .*|.* · Current)$/ })).toHaveText(["Use this printing"]);
  await page.keyboard.press("Escape");
  await expect(preview).toBeHidden();

  // Turning the setting on lists the non-English printing in both hosts.
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const settings = page.locator("#settings-overlay");
  await expect(settings).toBeVisible();
  await settings.getByRole("button", { name: "Cards and decks", exact: true }).click();
  const otherLanguages = settings.getByRole("switch", {
    name: "Show cards in other languages",
  });
  await expect(otherLanguages).not.toBeChecked();
  await otherLanguages.focus();
  await page.keyboard.press("Space");
  await expect(otherLanguages).toBeChecked();
  await page.keyboard.press("Escape");
  await expect(settings).toBeHidden();
  expect(await page.evaluate(() => window.localStorage.getItem("mtg-tool.printing-languages.v1"))).toBe("on");

  await tongueRow.click({ button: "right" });
  await page
    .getByRole("menu", { name: "Fixture Tongue actions" })
    .getByRole("menuitem", { name: "Change printing…" })
    .click();
  const reopened = page.getByRole("dialog", { name: "Change printing" });
  await reopened.getByRole("searchbox").fill("ja");
  await expect(reopened.locator(".deck-printing-sheet-card")).toHaveCount(1);
  await expect(reopened.locator(".deck-printing-sheet-card")).toContainText("#T01");
  await page.keyboard.press("Escape");
  await expect(reopened).toHaveCount(0);

  await tongueRow.hover();
  await tongueRow.locator(".deck-entry-thumbnail-button").click();
  await expect(preview).toBeVisible();
  await expect(preview.locator(".card-view-printing")).toContainText("#T01");
  await expect(preview.getByRole("combobox", { name: "Language" }).locator("option")).toHaveText([
    "English",
    "Japanese",
  ]);
});

test("another printing in the card view is only shown until Use this printing moves one copy", async ({
  page,
}, testInfo) => {
  await mockCardImages(page);
  // The card's second printing is a Japanese one.
  await page.addInitScript(() => window.localStorage.setItem("mtg-tool.printing-languages.v1", "on"));
  const deckId = await seedDeck(page, `Two printings ${testInfo.project.name} ${Date.now().toString(36)}`, [
    {
      name: "Fixture Dawn // Fixture Dusk",
      quantity: 4,
      board: "mainboard",
      oracleId: "10000000-0000-4000-8000-000000000001",
      printingId: "20000000-0000-4000-8000-000000000002",
    },
  ]);
  await page.goto(`/#decks/${deckId}`);
  await page
    .getByRole("button", { name: /^View Fixture Dawn .*card details/ })
    .first()
    .click();
  const view = page.locator("dialog.card-view");
  const printings = view.getByRole("region", { name: "Printings" });
  const from = printings.getByRole("button", { name: /#002a/ });
  const to = printings.getByRole("button", { name: /#001★/ });
  await expect(from).toHaveAccessibleName(/4 in deck/);
  const use = view.getByRole("button", { name: "Use this printing for 1 copy" });
  await expect(use).toHaveAttribute("aria-disabled", "true");
  await to.click();
  await expect(to).toHaveAttribute("aria-pressed", "true");
  await expect(view.locator(".card-view-printing")).toContainText("#001★");
  await page.waitForTimeout(1200);
  await expect(from).toHaveAccessibleName(/4 in deck/);
  expect((await (await page.request.get(`/api/decks/${deckId}`)).json()).document.version.revision).toBe(2);
  await use.click();
  await expect(from).toHaveAccessibleName(/3 in deck/);
  await expect(to).toHaveAccessibleName(/1 in deck/);
  await expect(to).toHaveAttribute("aria-pressed", "true");
  await use.click();
  await expect(from).toHaveAccessibleName(/2 in deck/);
  await expect(to).toHaveAccessibleName(/2 in deck/);
  await expect(page.locator("[data-save-state]")).toHaveAttribute("data-save-state", "idle", { timeout: 10_000 });
  await page.reload();
  await expect(from).toHaveAccessibleName(/2 in deck/);
  await expect(to).toHaveAccessibleName(/2 in deck/);
  const saved = await (await page.request.get(`/api/decks/${deckId}`)).json();
  // The store returns rows by entry id, which is random.
  expect(
    saved.document.version.entries
      .map((entry: { quantity: number; printing: { printingId?: string } }) => [
        entry.printing.printingId,
        entry.quantity,
      ])
      .sort(),
  ).toEqual([
    ["20000000-0000-4000-8000-000000000001", 2],
    ["20000000-0000-4000-8000-000000000002", 2],
  ]);
});

test("deck card view arrows follow the shown mana order after a printing change", async ({ page }, testInfo) => {
  await mockCardImages(page);
  await page.addInitScript(() => window.localStorage.setItem("mtg-tool.printing-languages.v1", "on"));
  const deckId = await seedDeck(page, `Card order ${testInfo.project.name} ${Date.now().toString(36)}`, [
    { name: "Fixture Art 01", quantity: 1, board: "mainboard", oracleId: artOracleId, printingId: artPrintingId },
    {
      name: "Fixture Hush",
      quantity: 1,
      board: "mainboard",
      oracleId: "40000000-0000-4000-8000-000000000013",
      printingId: "30000000-0000-4000-8000-000000000014",
    },
    {
      name: "Fixture Dawn // Fixture Dusk",
      quantity: 1,
      board: "mainboard",
      oracleId: "10000000-0000-4000-8000-000000000001",
      printingId: "20000000-0000-4000-8000-000000000002",
    },
  ]);
  await page.goto(`/#decks/${deckId}`);
  await page.getByRole("button", { name: "Sort, filter, and group cards" }).click();
  const organize = page.getByRole("group", { name: "Deck card organization" });
  await organize.locator("label", { hasText: "Sort by" }).locator("select").selectOption("manaValue");
  await page.keyboard.press("Escape");
  const rows = page.locator('section[aria-label="Mainboard"] .deck-entry-row');
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(0)).toContainText("Fixture Art 01");
  await expect(rows.nth(1)).toContainText("Fixture Dawn");
  await expect(rows.nth(2)).toContainText("Fixture Hush");
  await rows.nth(0).locator(".deck-entry-thumbnail-button").click();
  const view = page.locator("dialog.card-view");
  await expect(view).toHaveAccessibleName("Fixture Art 01");
  await view.getByRole("button", { name: "Next card" }).click();
  await expect(view).toHaveAccessibleName(/^Fixture Dawn/);
  const printings = view.getByRole("region", { name: "Printings" });
  await expect(printings.locator(".card-view-tile button")).toHaveCount(2);
  const other = printings.locator('.card-view-tile button[aria-pressed="false"]');
  await expect(other).toHaveCount(1);
  await other.click();
  await view.getByRole("button", { name: "Use this printing" }).click();
  await expect(view.locator(".card-view-status")).toContainText("1 copy moved");
  await expect(page.locator("[data-save-state]")).toHaveAttribute("data-save-state", "idle", { timeout: 10_000 });
  await expect(view).toHaveAccessibleName(/^Fixture Dawn/);
  await view.getByRole("button", { name: "Next card" }).click();
  await expect(view).toHaveAccessibleName("Fixture Hush");
});

test("the Commander search is a modal overlay with three close paths and focus return @mobile", async ({
  page,
}, testInfo) => {
  // The contrast check below must not read the deck name while it is still fading in.
  await page.emulateMedia({ reducedMotion: "reduce" });
  await mockCardImages(page);
  const title = `Commander slot ${testInfo.project.name} ${Date.now().toString(36)}`;
  const emptyDeckId = await seedDeck(page, title, [
    { name: "Fixture Art 01", quantity: 1, board: "mainboard", oracleId: artOracleId, printingId: artPrintingId },
  ]);
  const fullDeckId = await seedDeck(page, `${title} full`, [
    { name: "Fixture Art 01", quantity: 1, board: "commander", oracleId: artOracleId, printingId: artPrintingId },
  ]);
  for (const [width, height] of [
    [1280, 900],
    [390, 844],
  ] as const) {
    await page.setViewportSize({ width, height });
    await page.goto(`/#decks/${fullDeckId}`);
    await openEditableList(page);
    await expect(page.locator(".deck-content")).toBeVisible();
    const fullRowHeight = (await page.locator('section[aria-label="Commander"] .deck-entry-row').boundingBox())!.height;
    await page.goto(`/#decks/${emptyDeckId}`);
    await openEditableList(page);
    await expect(page.locator(".deck-content")).toBeVisible();
    const slot = page.locator('section[aria-label="Commander"] .deck-commander-slot');
    await expect(slot).toHaveCount(1);
    await expect(page.locator('section[aria-label="Commander"] .deck-entry-row')).toHaveCount(0);
    const slotHeight = (await slot.boundingBox())!.height;
    expect(Math.abs(slotHeight - fullRowHeight)).toBeLessThanOrEqual(2);
    const choose = page.getByRole("button", { name: "Choose commander", exact: true });
    await expect(choose).toBeVisible();
    const dialog = page.getByRole("dialog", { name: "Add a Commander" });
    const search = dialog.getByRole("searchbox", { name: "Search for a commander" });

    // Escape closes and returns focus to the slot.
    await choose.click();
    await expect(dialog).toBeVisible();
    await expect(search).toBeFocused();
    await expect(search).toHaveAttribute("placeholder", "Search commanders");
    await expect(dialog.getByText("Type a card name", { exact: true })).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Collection", exact: true })).toHaveAttribute(
      "aria-pressed",
      "false",
    );
    for (const removed of ["Choose Commander", "Cancel", "Commander"])
      await expect(dialog.getByRole("heading", { name: removed })).toHaveCount(0);
    await expect(dialog.getByRole("button", { name: "Cancel", exact: true })).toHaveCount(0);
    expect((await scan(page)).violations).toEqual([]);
    if (width === 390) {
      // The results popover must stay inside the phone viewport and scroll inside its own box.
      await search.fill("Fixture");
      const results = dialog.locator(".deck-commander-search-list");
      await expect(results.getByRole("button").first()).toBeVisible();
      const resultsBox = await results.boundingBox();
      expect(resultsBox).not.toBeNull();
      expect(resultsBox!.y + resultsBox!.height).toBeLessThanOrEqual(height);
      const overflow = await results.evaluate((element) => ({
        overflowY: getComputedStyle(element).overflowY,
        scrollHeight: element.scrollHeight,
        clientHeight: element.clientHeight,
      }));
      expect(overflow.overflowY).toBe("auto");
      expect(overflow.scrollHeight).toBeGreaterThan(overflow.clientHeight);
      expect((await scan(page)).violations).toEqual([]);
    }
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(choose).toBeFocused();

    // The X in the corner closes and returns focus to the slot.
    await choose.click();
    await expect(dialog).toBeVisible();
    await dialog.getByRole("button", { name: "Close commander search" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(choose).toBeFocused();

    // A click on the backdrop closes and returns focus to the slot.
    await choose.click();
    await expect(dialog).toBeVisible();
    await page.locator(".deck-modal-backdrop").click({ position: { x: 2, y: 2 } });
    await expect(dialog).toHaveCount(0);
    await expect(choose).toBeFocused();

    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
    expect((await scan(page)).violations).toEqual([]);
  }

  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`/#decks/${emptyDeckId}`);
  await openEditableList(page);
  await expect(page.locator(".deck-content")).toBeVisible();
  await page.getByRole("button", { name: "Choose commander", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Add a Commander" });
  const search = dialog.getByRole("searchbox", { name: "Search for a commander" });
  // Fixture Art 10 has a normal scan but no small scan; the row must ask for normal.
  await search.fill("Fixture Art 10");
  await expect(dialog.locator(".deck-commander-candidate .deck-entry-thumbnail img")).toHaveAttribute(
    "src",
    `/api/images/${art10PrintingId}/-1/normal`,
  );
  await search.fill("Fixture Art 01");
  await dialog.getByRole("button", { name: "Fixture Art 01", exact: true }).first().click();
  const commanderRow = page.locator('section[aria-label="Commander"] .deck-entry-row');
  await expect(commanderRow).toHaveCount(1);
  await expect(commanderRow).toHaveClass(/deck-entry-row--commander/);
  await expect(commanderRow).toBeFocused();
  await expect(page.locator('section[aria-label="Commander"] .deck-commander-slot')).toHaveCount(0);
  await expect(chip(page)).toContainText("Added Fixture Art 01 to Commander");
  await expect(dialog).toHaveCount(0);
  await expect(page.locator(".deck-save-state")).toHaveText("All changes saved", { timeout: 10000 });
  // One overlay add is one undo step; Undo/Redo stays on the page and never reopens the overlay.
  await page.getByRole("button", { name: "Undo deck change" }).click();
  await expect(commanderRow).toHaveCount(0);
  await expect(page.locator('section[aria-label="Commander"] .deck-commander-slot')).toHaveCount(1);
  await expect(dialog).toHaveCount(0);
  await page.getByRole("button", { name: "Redo deck change" }).click();
  await expect(commanderRow).toHaveCount(1);
  await expect(dialog).toHaveCount(0);
  await expect(page.locator(".deck-save-state")).toHaveText("All changes saved", { timeout: 10000 });
  expect((await scan(page)).violations).toEqual([]);
});

test("setting a Commander through the row menu never leaves the Commander search open", async ({ page }, testInfo) => {
  const deckId = await seedDeck(page, `Commander menu ${testInfo.project.name} ${Date.now().toString(36)}`, [
    { name: "Legend Test", quantity: 1, board: "mainboard", oracleId: legendOracleId, printingId: legendPrintingId },
  ]);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`/#decks/${deckId}`);
  await openEditableList(page);
  await expect(page.locator(".deck-content")).toBeVisible();
  const row = page.locator('section[aria-label="Mainboard"] .deck-entry-row').filter({ hasText: "Legend Test" });

  // The menu path on a deck without a Commander opens no search takeover.
  await row.click({ button: "right" });
  await page
    .getByRole("menu", { name: "Legend Test actions" })
    .getByRole("menuitem", { name: "Move to commander" })
    .click();
  await expect(page.locator('section[aria-label="Commander"] .deck-entry-row')).toHaveCount(1);
  await expect(page.getByRole("dialog", { name: "Add a Commander" })).toHaveCount(0);
  await settleBuildDraft(page); // leaving a dirty draft would ask first

  // A search left open by another path closes as soon as the slot fills.
  const staleDeckId = await seedDeck(page, `Commander stale ${testInfo.project.name} ${Date.now().toString(36)}`, [
    { name: "Legend Test", quantity: 1, board: "mainboard", oracleId: legendOracleId, printingId: legendPrintingId },
  ]);
  await page.goto(`/#decks/${staleDeckId}`);
  await openEditableList(page);
  await expect(page.locator(".deck-content")).toBeVisible();
  await page.getByRole("button", { name: "Choose commander", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Add a Commander" });
  await expect(dialog).toBeVisible();
  // Open the row menu programmatically while the modal is up, then choose the same move.
  await page.evaluate(() => {
    document
      .querySelector('section[aria-label="Mainboard"] .deck-entry-row')
      ?.dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: 20, clientY: 20 }),
      );
  });
  const menu = page.getByRole("menu", { name: "Legend Test actions" });
  await expect(menu).toBeVisible();
  await menu.getByRole("menuitem", { name: "Move to commander" }).evaluate((item) => (item as HTMLElement).click());
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('section[aria-label="Commander"] .deck-entry-row')).toHaveCount(1);
  await expect(page.locator(".deck-save-state")).toHaveText("All changes saved", { timeout: 10000 });
});

test("deck rows open an accessible custom context menu; elsewhere the browser menu stays @mobile", async ({
  page,
}, testInfo) => {
  const deckId = await seedDeck(page, `Context menu ${testInfo.project.name} ${Date.now().toString(36)}`, [
    { name: "Fixture Art 01", quantity: 1, board: "mainboard", oracleId: artOracleId, printingId: artPrintingId },
    { name: "Fixture Art 02", quantity: 1, board: "mainboard", oracleId: art2OracleId, printingId: art2PrintingId },
    {
      name: "Fixture Tongue",
      quantity: 2,
      board: "mainboard",
      oracleId: tongueOracleId,
      printingId: tongueJapanesePrintingId,
    },
  ]);
  // Playwright may scroll a row into view itself; an animated scroll would end after the menu opened and close it.
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`/#decks/${deckId}`);
  await openEditableList(page);
  await expect(page.locator(".deck-content")).toBeVisible();
  const mainboardRow = (name: string) =>
    page.locator('section[aria-label="Mainboard"] .deck-entry-row').filter({ hasText: name });
  const tongue = mainboardRow("Fixture Tongue");
  const menu = page.getByRole("menu", { name: "Fixture Tongue actions" });

  // Right-click opens the small menu and focuses its first item.
  await tongue.click({ button: "right" });
  await expect(menu).toBeVisible();
  await expect(menu.getByRole("menuitem").first()).toBeFocused();
  expect(await menu.getByRole("menuitem").allTextContents()).toEqual([
    "− Quantity",
    "+ Quantity",
    "Change printing…",
    "Move to…",
    "Remove card",
  ]);
  await page.keyboard.press("ArrowDown");
  await expect(menu.getByRole("menuitem").nth(1)).toBeFocused();
  await page.keyboard.press("End");
  await expect(menu.getByRole("menuitem").last()).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await expect(tongue).toBeFocused();

  // Shift+F10 from a focused row control opens it; Escape returns to the row.
  await tongue.getByRole("button", { name: "Increase Fixture Tongue quantity" }).focus();
  await page.keyboard.press("Shift+F10");
  await expect(menu).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await expect(tongue).toBeFocused();

  // Right-click on a heading does not suppress the browser menu and opens nothing.
  await page.evaluate(() => {
    (window as unknown as { contextMenuPrevented?: boolean }).contextMenuPrevented = false;
    document.addEventListener("contextmenu", (event) => {
      (window as unknown as { contextMenuPrevented?: boolean }).contextMenuPrevented = event.defaultPrevented;
    });
  });
  await page.locator("#decks-title").click({ button: "right" });
  await expect(menu).toHaveCount(0);
  expect(
    await page.evaluate(() => (window as unknown as { contextMenuPrevented?: boolean }).contextMenuPrevented),
  ).toBe(false);

  // Tab and Shift+Tab leave the menu into the adjacent tabbables, not back into the row.
  const firstRow = mainboardRow("Fixture Art 01");
  const tabMenu = page.getByRole("menu", { name: "Fixture Art 01 actions" });
  await firstRow.click({ button: "right" });
  await expect(tabMenu).toBeVisible();
  await page.keyboard.press("Tab");
  await expect(tabMenu).toHaveCount(0);
  await expect(page.getByRole("button", { name: "View Fixture Art 02 card details" }).first()).toBeFocused();
  await firstRow.click({ button: "right" });
  await expect(tabMenu).toBeVisible();
  await page.keyboard.press("Shift+Tab");
  await expect(tabMenu).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Choose commander" })).toBeFocused();

  // The last row tabs forward to Suggested swaps and back to the previous row's last control.
  const lastRow = mainboardRow("Fixture Tongue");
  await lastRow.click({ button: "right" });
  await expect(menu).toBeVisible();
  await page.keyboard.press("Tab");
  await expect(menu).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Suggested swaps" })).toBeFocused();
  await lastRow.click({ button: "right" });
  await expect(menu).toBeVisible();
  await page.keyboard.press("Shift+Tab");
  await expect(menu).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Increase Fixture Art 02 quantity" })).toBeFocused();

  // Move to another board through the menu, then change the exact printing.
  await tongue.click({ button: "right" });
  await menu.getByRole("menuitem", { name: "Move to…" }).click();
  await menu.getByRole("menuitem", { name: "Sideboard" }).click();
  await expect(menu).toHaveCount(0);
  const sideboardRow = page
    .locator('section[aria-label="Sideboard"] .deck-entry-row')
    .filter({ hasText: "Fixture Tongue" });
  await expect(sideboardRow).toHaveCount(1);
  await expect(chip(page)).toContainText("Moved Fixture Tongue to Sideboard");
  await sideboardRow.evaluate((row) => row.scrollIntoView({ block: "center", behavior: "instant" }));
  await sideboardRow.click({ button: "right" });
  await menu.getByRole("menuitem", { name: "Change printing…" }).click();
  const dialog = page.getByRole("dialog", { name: "Change printing" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("searchbox")).toBeFocused();
  // Axe must not scan the dimmed stale validation of the move that is still saving.
  await expect(page.locator(".deck-save-state")).toHaveText("All changes saved", { timeout: 10000 });
  expect((await scan(page)).violations).toEqual([]);
  // Both exact printings share a collector number; the shared tiles have no Use/Current buttons.
  await expect(dialog.locator(".deck-printing-sheet-card")).toHaveCount(2);
  await expect(dialog.locator(".deck-printing-sheet-assign")).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: /^(Regular|Foil|Etched|Use .*|.* · Current)$/ })).toHaveCount(0);
  await expect(dialog).not.toContainText(/English|Japanese/);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);

  // A stale refusal is shown for a row removed behind an open menu.
  const art2 = mainboardRow("Fixture Art 02");
  await art2.click({ button: "right" });
  const art2Menu = page.getByRole("menu", { name: "Fixture Art 02 actions" });
  await art2Menu.getByRole("menuitem", { name: "Move to…" }).click();
  // Remove the row behind the open menu, then choose a move: the refusal must reach the message area.
  await page.evaluate(() =>
    document
      .querySelector<HTMLButtonElement>(
        'button[aria-label="Decrease Fixture Art 02 quantity and remove it from the deck"]',
      )
      ?.click(),
  );
  await expect(art2).toHaveCount(0);
  await expect(page.locator(".deck-save-state")).toHaveText("All changes saved", { timeout: 10000 });
  await art2Menu.getByRole("menuitem", { name: "Sideboard" }).click();
  await expect(page.locator(".deck-message")).toContainText("This card is no longer in the active deck.");
  await page.locator(".deck-message").getByRole("button", { name: "Dismiss" }).click();
  await expect(page.locator(".deck-save-state")).toHaveText("All changes saved", { timeout: 10000 });
  expect((await scan(page)).violations).toEqual([]);

  // 390 px: the menu stays inside the viewport and remains keyboard-operable.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/#decks/${deckId}`);
  await openEditableList(page);
  await expect(page.locator(".deck-content")).toBeVisible();
  const narrowRow = page
    .locator('section[aria-label="Sideboard"] .deck-entry-row')
    .filter({ hasText: "Fixture Tongue" });
  await narrowRow.scrollIntoViewIfNeeded();
  await narrowRow.focus();
  await page.keyboard.press("Shift+F10");
  const narrowMenu = page.getByRole("menu", { name: "Fixture Tongue actions" });
  await expect(narrowMenu).toBeVisible();
  const box = await narrowMenu.boundingBox();
  expect(box).not.toBeNull();
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width).toBeLessThanOrEqual(390);
  expect(box!.y).toBeGreaterThanOrEqual(0);
  expect(box!.y + box!.height).toBeLessThanOrEqual(844);
  expect((await scan(page)).violations).toEqual([]);
  await page.keyboard.press("Escape");
  await expect(narrowMenu).toHaveCount(0);
  await expect(narrowRow).toBeFocused();
});

test("the Commander overlay lists every binder and + Commander waits for a saving deck @mobile", async ({
  page,
}, testInfo) => {
  const candidate = (
    name: string,
    oracleId: string,
    printingId: string,
    finish: "foil" | "nonfoil",
    quantity: number,
  ) => ({ key: oracleId, oracleId, printingId, finish, cardName: name, quantity, imageFace: 0 });
  let candidateReads = 0;
  await page.route(/\/api\/collection\/named\/candidates$/, (route) => {
    candidateReads += 1;
    return route.fulfill({
      json: {
        candidates: [
          candidate("Fixture Art 01", artOracleId, artPrintingId, "nonfoil", 1),
          // Two owned copies across binders stay one candidate.
          candidate("Fixture Art 02", art2OracleId, art2PrintingId, "foil", 2),
        ],
        truncated: false,
      },
    });
  });
  for (const [width, height] of [
    [1280, 900],
    [390, 844],
  ] as const) {
    candidateReads = 0;
    const deckId = await seedDeck(
      page,
      `Commander collection ${width} ${testInfo.project.name} ${Date.now().toString(36)}`,
      [{ name: "Fixture Art 01", quantity: 1, board: "mainboard", oracleId: artOracleId, printingId: artPrintingId }],
    );
    await page.setViewportSize({ width, height });
    await page.goto(`/#decks/${deckId}`);
    await openEditableList(page);
    await expect(page.locator(".deck-content")).toBeVisible();

    // A slow save disables "+ Commander" until the deck write settles.
    const delayed = /\/api\/decks\/[^/]+\/versions$/;
    await page.route(delayed, async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 2500));
      await route.continue();
    });
    await activateQuantity(page.getByRole("button", { name: "Increase Fixture Art 01 quantity" }));
    const choose = page.getByRole("button", { name: "Choose commander", exact: true });
    await expect(choose).toBeDisabled();
    await page.unroute(delayed);
    await expect(page.locator(".deck-save-state")).toHaveText("All changes saved", { timeout: 15000 });
    await expect(choose).toBeEnabled();
    await choose.click();
    const dialog = page.getByRole("dialog", { name: "Add a Commander" });
    await expect(dialog).toBeVisible();

    const collection = dialog.getByRole("button", { name: "Collection", exact: true });
    await expect(collection).toHaveAttribute("aria-pressed", "false");
    // The Collection list is not read until the toggle is on.
    expect(candidateReads).toBe(0);
    await collection.click();
    await expect(collection).toHaveAttribute("aria-pressed", "true");
    const rows = dialog.locator(".deck-commander-candidate");
    await expect(rows).toHaveCount(2);
    expect(candidateReads).toBe(1);
    await expect(rows.nth(0)).toContainText("Fixture Art 01");
    await expect(rows.nth(1)).toContainText("Fixture Art 02");
    await expect(rows.nth(0).locator(".foil-sheen-overlay")).toHaveCount(0);
    await expect(rows.nth(1).locator(".foil-sheen-overlay")).toHaveCount(1);
    await expect(rows.nth(1).locator(".deck-mana-cost, .deck-cost-unknown")).toHaveCount(1);
    await expect(dialog.locator(".deck-set-icon-wrap, .deck-set-icon-fallback")).toHaveCount(0);
    // The dimmed stale validation behind the overlay is not under test; wait for the slow save to settle.
    await expect(page.locator(".deck-save-state")).toHaveText("All changes saved", { timeout: 15000 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
    expect((await scan(page)).violations).toEqual([]);

    // Typing searches inside the collection (the fixture store has none); Collection off searches the catalog.
    const searchBox = dialog.getByRole("searchbox", { name: "Search for a commander" });
    await searchBox.fill("Fixture Art 02");
    await expect(dialog.getByText("No matching cards in your active collection.")).toBeVisible();
    await collection.click();
    await expect(rows.first()).toContainText("Fixture Art 02");
    await searchBox.fill("F");
    await expect(dialog.getByText("Type at least 2 characters", { exact: true })).toBeVisible();
    await searchBox.fill("");
    await expect(dialog.getByText("Type a card name", { exact: true })).toBeVisible();
    await collection.click();
    await expect(rows).toHaveCount(2);

    if (width === 1280) {
      // The owned printing travels with the pick (the fixture only prints Normal, so the foil row is display-only).
      await rows.nth(0).getByRole("button", { name: "Fixture Art 01" }).click();
      await expect(dialog).toHaveCount(0);
      await expect(page.locator('section[aria-label="Commander"] .deck-entry-row')).toContainText("Fixture Art 01");
      // Once a Commander is set, the only add/swap route is the row menu.
      await expect(page.getByRole("button", { name: "Add another commander" })).toHaveCount(0);
      await expect(page.locator('section[aria-label="Commander"] .deck-commander-slot')).toHaveCount(0);
      await expect(page.locator(".deck-save-state")).toHaveText("All changes saved", { timeout: 15000 });
      const saved = (await (await page.request.get(`/api/decks/${deckId}`)).json()) as {
        document: {
          version: { entries: Array<{ name: string; board: string; printing: { printingId?: string } }> };
        };
      };
      const commander = saved.document.version.entries.find((entry) => entry.board === "commander");
      expect(commander?.name).toBe("Fixture Art 01");
      expect(commander?.printing.printingId).toBe(artPrintingId);
    } else {
      await page.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);
    }
  }
});

test("Replace as Commander asks which Commander, preserves the other, and one Undo restores both", async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== "chromium-desktop", "Both widths and axe are checked in one desktop run.");
  const deckId = await seedDeck(page, `Replace commander ${Date.now().toString(36)}`, [
    { name: "Legend Test", quantity: 1, board: "commander", oracleId: legendOracleId, printingId: legendPrintingId },
    {
      name: "Permission Test",
      quantity: 1,
      board: "commander",
      oracleId: permissionOracleId,
      printingId: permissionPrintingId,
    },
    {
      name: "Partner Test",
      quantity: 1,
      board: "mainboard",
      oracleId: partnerOracleId,
      printingId: partnerPrintingId,
    },
  ]);
  for (const [width, height] of [
    [1280, 900],
    [390, 844],
  ] as const) {
    await page.setViewportSize({ width, height });
    await page.goto(`/#decks/${deckId}`);
    await openEditableList(page);
    await expect(page.locator(".deck-content")).toBeVisible();
    const commanderRows = page.locator('section[aria-label="Commander"] .deck-entry-row');
    const mainRows = page.locator('section[aria-label="Mainboard"] .deck-entry-row');
    const target = mainRows.filter({ hasText: "Partner Test" });
    const openRowMenu = async () => {
      // A smooth scroll still in flight would dismiss the menu it just opened.
      await page.evaluate(() => {
        document.documentElement.style.scrollBehavior = "auto";
      });
      await target.evaluate((element) => element.scrollIntoView({ block: "center" }));
      await page.evaluate(() => {
        document.documentElement.style.scrollBehavior = "";
      });
      await page.waitForTimeout(50);
      await target.click({ button: "right" });
    };

    await openRowMenu();
    const menu = page.getByRole("menu", { name: "Partner Test actions" });
    await menu.getByRole("menuitem", { name: "Replace as Commander", exact: true }).click();

    const chooser = page.getByRole("menu", { name: "Choose commander to replace" });
    await expect(chooser).toBeVisible();
    expect(await chooser.getByRole("menuitem").allTextContents()).toEqual([
      "Replace Legend Test",
      "Replace Permission Test",
    ]);
    await expect(chooser.getByRole("menuitem").first()).toBeFocused();
    expect((await scan(page)).violations).toEqual([]);

    // Escape leaves the deck untouched and returns focus to the row that opened the menu.
    await page.keyboard.press("Escape");
    await expect(chooser).toHaveCount(0);
    await expect(target).toBeFocused();
    await expect(commanderRows).toHaveCount(2);

    // The chooser replaces only the selected Commander; the other keeps the slot.
    await openRowMenu();
    await menu.getByRole("menuitem", { name: "Replace as Commander", exact: true }).click();
    await chooser.getByRole("menuitem", { name: "Replace Permission Test", exact: true }).click();
    await expect(commanderRows.filter({ hasText: "Legend Test" })).toHaveCount(1);
    await expect(commanderRows.filter({ hasText: "Partner Test" })).toHaveCount(1);
    await expect(mainRows.filter({ hasText: "Permission Test" })).toHaveCount(1);
    await expect(chip(page)).toContainText("Replaced the Commander with Partner Test");
    await expect(page.locator(".deck-save-state")).toHaveText("All changes saved", { timeout: 10000 });
    expect((await scan(page)).violations).toEqual([]);

    // One revision, one Undo: both Commander slots return to the saved state.
    await page.getByRole("button", { name: "Undo deck change" }).click();
    await expect(commanderRows.filter({ hasText: "Legend Test" })).toHaveCount(1);
    await expect(commanderRows.filter({ hasText: "Permission Test" })).toHaveCount(1);
    await expect(mainRows.filter({ hasText: "Partner Test" })).toHaveCount(1);
    await expect(chip(page)).toContainText("Undid Replaced the Commander with Partner Test");
    await expect(page.locator(".deck-save-state")).toHaveText("All changes saved", { timeout: 10000 });
    expect((await scan(page)).violations).toEqual([]);
  }
});

test("Replace chooser distinguishes duplicate Commander names", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "chromium-desktop", "Both widths are checked in one run.");
  const duplicate = {
    name: "Legend Test",
    quantity: 1,
    board: "commander" as const,
    oracleId: legendOracleId,
    printingId: legendPrintingId,
  };
  const deckId = await seedDeck(page, "Duplicate Commander names", [
    { ...duplicate, entryId: "f0000000-0000-4000-8000-000000000001" },
    { ...duplicate, entryId: "a0000000-0000-4000-8000-000000000002" },
    {
      name: "Partner Test",
      quantity: 1,
      board: "mainboard",
      oracleId: partnerOracleId,
      printingId: partnerPrintingId,
    },
  ]);
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`/#decks/${deckId}`);
    await openEditableList(page);
    const target = page.locator('section[aria-label="Mainboard"] .deck-entry-row').filter({ hasText: "Partner Test" });
    await target.evaluate((element) => element.scrollIntoView({ behavior: "instant", block: "center" }));
    await target.click({ button: "right" });
    await page.getByRole("menuitem", { name: "Replace as Commander", exact: true }).click();
    const chooser = page.getByRole("menu", { name: "Choose commander to replace" });
    expect(await chooser.getByRole("menuitem").allTextContents()).toEqual([
      "Replace Legend Test (Commander 1)",
      "Replace Legend Test (Commander 2)",
    ]);
    const commanders = page.locator('section[aria-label="Commander"] .deck-entry-row');
    const chosen = commanders.filter({ hasText: "Legend Test (Commander 2)" });
    const chosenId = await chosen.getAttribute("data-entry-id");
    expect(chosenId).toBe("f0000000-0000-4000-8000-000000000001");
    expect((await scan(page)).violations).toEqual([]);
    await chooser.getByRole("menuitem", { name: "Replace Legend Test (Commander 2)", exact: true }).click();
    await expect(page.locator(`section[aria-label="Mainboard"] [data-entry-id="${chosenId}"]`)).toHaveCount(1);
    await expect(page.locator(`section[aria-label="Commander"] [data-entry-id="${chosenId}"]`)).toHaveCount(0);
    await expect(
      page.locator('section[aria-label="Commander"] [data-entry-id="a0000000-0000-4000-8000-000000000002"]'),
    ).toHaveCount(1);
    await expect(page.locator(".deck-save-state")).toHaveText("All changes saved", { timeout: 10000 });
    await page.getByRole("button", { name: "Undo deck change" }).click();
    await expect(chosen).toHaveCount(1);
    await expect(page.locator(".deck-save-state")).toHaveText("All changes saved", { timeout: 10000 });
  }
});

test("a legal card can become a second Commander from the row menu, with no header plus", async ({
  page,
}, testInfo) => {
  const deckId = await seedDeck(page, `Two commanders ${testInfo.project.name} ${Date.now().toString(36)}`, [
    { name: "Legend Test", quantity: 1, board: "commander", oracleId: legendOracleId, printingId: legendPrintingId },
    {
      name: "Permission Test",
      quantity: 1,
      board: "mainboard",
      oracleId: permissionOracleId,
      printingId: permissionPrintingId,
    },
    {
      name: "Partner Test",
      quantity: 1,
      board: "mainboard",
      oracleId: partnerOracleId,
      printingId: partnerPrintingId,
    },
    // 100 playable cards so the header offers Validate; this test checks the pair reason.
    { name: "Fixture Art 03", quantity: 97, board: "mainboard", oracleId: art3OracleId, printingId: art3PrintingId },
  ]);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`/#decks/${deckId}`);
  await openEditableList(page);
  await expect(page.locator(".deck-content")).toBeVisible();
  const commanderRows = page.locator('section[aria-label="Commander"] .deck-entry-row');
  await expect(commanderRows).toHaveCount(1);

  // The menu offers the move even though a Commander exists.
  await page
    .locator('section[aria-label="Mainboard"] .deck-entry-row')
    .filter({ hasText: "Permission Test" })
    .click({ button: "right" });
  const menu = page.getByRole("menu", { name: "Permission Test actions" });
  const move = menu.getByRole("menuitem", { name: "Move to commander" });
  await expect(move).not.toHaveAttribute("aria-disabled", "true");
  await move.click();
  await expect(commanderRows).toHaveCount(2);
  await expect(page.locator(".deck-save-state")).toHaveText("All changes saved", { timeout: 10000 });
  // #1299: a changed draft validates on demand, so press Validate before reading the reasons.
  await page.getByRole("button", { name: "Validate", exact: true }).click();
  // #1464: the reasons are a separate issues list, not a popover inside the status chip.
  await expect(
    page.getByRole("region", { name: "Deck validation summary" }).locator(".deck-issues-list li"),
  ).toHaveText(["Legend Test and Permission Test cannot lead the deck together."], { timeout: 10000 });
  // The bar's deck-name fade is a colour transition; let it settle before axe reads the text colour.
  await page.waitForFunction(() => {
    const name = document.querySelector<HTMLElement>(".build-tabs-deck-name");
    if (!name) return true;
    const opacity = getComputedStyle(name).opacity;
    return opacity === "0" || opacity === "1";
  });
  expect((await scan(page)).violations).toEqual([]);

  // There is no header "+"; the row menu remains the way to add another Commander.
  await expect(page.getByRole("button", { name: "Add another commander", exact: true })).toHaveCount(0);
  await page
    .locator('section[aria-label="Mainboard"] .deck-entry-row')
    .filter({ hasText: "Partner Test" })
    .click({ button: "right" });
  const partnerMenu = page.getByRole("menu", { name: "Partner Test actions" });
  await partnerMenu.getByRole("menuitem", { name: "Move to commander" }).click();
  await expect(commanderRows).toHaveCount(3);
  await expect(page.getByRole("dialog", { name: "Add a Commander" })).toHaveCount(0);
  await settleBuildDraft(page); // leaving a dirty draft would ask first
  await expect(page.locator(".deck-save-state")).toHaveText("All changes saved", { timeout: 10000 });
});

function longDeckEntries() {
  const cards = [
    { name: "Fixture Art 01", oracleId: artOracleId, printingId: artPrintingId },
    { name: "Fixture Art 02", oracleId: art2OracleId, printingId: art2PrintingId },
    { name: "Fixture Tongue", oracleId: tongueOracleId, printingId: tongueEnglishPrintingId },
  ];
  const entries: SeedEntry[] = [
    { name: "Fixture Art 01", quantity: 1, board: "commander", oracleId: artOracleId, printingId: artPrintingId },
  ];
  for (let index = 0; index < 36; index += 1) {
    const card = cards[index % cards.length]!;
    entries.push({
      name: `${card.name} ${String(index + 1).padStart(2, "0")}`,
      quantity: 1,
      board: "mainboard",
      oracleId: card.oracleId,
      printingId: card.printingId,
    });
  }
  const targetId = randomUUID();
  entries.push({
    entryId: targetId,
    name: "Fixture Tongue Target",
    quantity: 3,
    board: "mainboard",
    oracleId: tongueOracleId,
    printingId: tongueEnglishPrintingId,
  });
  return { entries, targetId };
}

type RowGeometry = {
  rowTop: number;
  rowHeight: number;
  docHeight: number;
  pinned: { top: number; height: number } | null;
  validationHeight: number;
  controls: Array<{ x: number; y: number; width: number; height: number }>;
};

async function rowGeometry(page: Page, entryId: string): Promise<RowGeometry> {
  return page.evaluate((entryId) => {
    const row = document.querySelector<HTMLElement>(`[data-entry-id="${entryId}"]`);
    if (!row) throw new Error(`Missing deck row ${entryId}`);
    const measured = (element: Element) => {
      const rect = element.getBoundingClientRect();
      return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
    };
    // Layout, not scroll: revealing a focused control may scroll the page.
    const measuredInDocument = (element: Element) => {
      const rect = measured(element);
      return { ...rect, y: rect.y + window.scrollY };
    };
    const pinned = document.querySelector(".deck-stats-pinned");
    const pinnedBox = pinned ? measured(pinned) : null;
    const rowRect = row.getBoundingClientRect();
    const controls = [
      ...row.querySelectorAll<HTMLElement>(".deck-entry-edit-controls button, .deck-entry-edit-controls input"),
    ];
    return {
      rowTop: rowRect.top + window.scrollY,
      rowHeight: rowRect.height,
      docHeight: document.documentElement.scrollHeight,
      pinned: pinnedBox ? { top: pinnedBox.y, height: pinnedBox.height } : null,
      validationHeight: document.querySelector(".deck-validation-summary")?.getBoundingClientRect().height ?? 0,
      controls: controls.map(measuredInDocument),
    };
  }, entryId);
}

function expectStableGeometry(
  actual: RowGeometry,
  baseline: RowGeometry,
  label: string,
  { ignoreDocumentHeight = false, ignoreRowTop = false } = {},
) {
  if (!ignoreRowTop) expect(Math.abs(actual.rowTop - baseline.rowTop), `${label}: row top`).toBeLessThanOrEqual(1);
  expect(Math.abs(actual.rowHeight - baseline.rowHeight), `${label}: row height`).toBeLessThanOrEqual(1);
  if (!ignoreDocumentHeight)
    expect(Math.abs(actual.docHeight - baseline.docHeight), `${label}: document height`).toBeLessThanOrEqual(1);
  expect(
    Math.abs(actual.validationHeight - baseline.validationHeight),
    `${label}: validation height`,
  ).toBeLessThanOrEqual(1);
  expect(actual.pinned !== null, `${label}: pinned stats present`).toBe(baseline.pinned !== null);
  if (actual.pinned && baseline.pinned) {
    expect(Math.abs(actual.pinned.top - baseline.pinned.top), `${label}: pinned top`).toBeLessThanOrEqual(1);
    expect(Math.abs(actual.pinned.height - baseline.pinned.height), `${label}: pinned height`).toBeLessThanOrEqual(1);
  }
  expect(actual.controls).toHaveLength(baseline.controls.length);
  for (let index = 0; index < actual.controls.length; index += 1) {
    expect(
      Math.abs(actual.controls[index]!.width - baseline.controls[index]!.width),
      `${label}: control ${index} width`,
    ).toBeLessThanOrEqual(1);
    expect(
      Math.abs(actual.controls[index]!.x - baseline.controls[index]!.x),
      `${label}: control ${index} x`,
    ).toBeLessThanOrEqual(1);
    // A leading banner may move the whole row; its controls must still sit in the same place.
    const rowShift = ignoreRowTop ? actual.rowTop - baseline.rowTop : 0;
    expect(
      Math.abs(actual.controls[index]!.y - rowShift - baseline.controls[index]!.y),
      `${label}: control ${index} y`,
    ).toBeLessThanOrEqual(1);
  }
}

test("a long deck keeps rows, stats and quantity controls stable through pending, save, expiry and failure @mobile", async ({
  page,
}, testInfo) => {
  test.setTimeout(60_000);
  const { entries, targetId } = longDeckEntries();
  const deckId = await seedDeck(page, `Stable layout ${testInfo.project.name} ${Date.now().toString(36)}`, entries);
  const target = "Fixture Tongue Target";
  const row = page.locator(`[data-entry-id="${targetId}"]`);

  for (const [width, height] of [
    [1280, 900],
    [390, 844],
  ] as const) {
    await page.setViewportSize({ width, height });
    await page.goto(`/#decks/${deckId}`);
    await page.reload();
    await expect(page.locator(".deck-content")).toBeVisible();
    await openEditableList(page);
    const headerStats = page.locator(".deck-header-actions .deck-stats-trigger");
    await headerStats.click();
    await expect(page.locator(".deck-stats-pinned")).toBeVisible();
    await row.evaluate((element) => element.scrollIntoView({ behavior: "instant", block: "center" }));
    await row.getByRole("button", { name: `Increase ${target} quantity` }).focus();
    await page.waitForTimeout(100);

    const pinnedBaseline = await rowGeometry(page, targetId);
    let release!: () => void;
    let hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route(/\/api\/decks\/[^/]+\/versions$/, async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      await hold;
      return route.continue();
    });
    await page.keyboard.press("Enter");
    await expect(page.locator("[data-save-state]")).toHaveAttribute("data-save-state", "saving");
    await expect(page.locator(".deck-stats-pinned")).toBeVisible();
    expectStableGeometry(await rowGeometry(page, targetId), pinnedBaseline, `${width} pinned pending`);
    release();
    await expect(page.locator("[data-save-state]")).toHaveAttribute("data-save-state", "idle", { timeout: 10000 });
    await page.waitForTimeout(100);
    expectStableGeometry(await rowGeometry(page, targetId), pinnedBaseline, `${width} pinned saved notice`);
    await page.waitForTimeout(4300);
    expectStableGeometry(await rowGeometry(page, targetId), pinnedBaseline, `${width} pinned notice expired`);
    await page.unrouteAll({ behavior: "wait" });

    // Unpinned: the same rows and controls must hold without the stats panel.
    await headerStats.click();
    await expect(page.locator(".deck-stats-pinned")).toHaveCount(0);
    await row.evaluate((element) => element.scrollIntoView({ behavior: "instant", block: "center" }));
    await row.getByRole("button", { name: `Increase ${target} quantity` }).focus();
    await page.waitForTimeout(100);
    const unpinnedBaseline = await rowGeometry(page, targetId);
    hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route(/\/api\/decks\/[^/]+\/versions$/, async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      await hold;
      return route.continue();
    });
    await page.keyboard.press("Enter");
    await expect(page.locator("[data-save-state]")).toHaveAttribute("data-save-state", "saving");
    expectStableGeometry(await rowGeometry(page, targetId), unpinnedBaseline, `${width} unpinned pending`);
    release();
    await expect(page.locator("[data-save-state]")).toHaveAttribute("data-save-state", "idle", { timeout: 10000 });
    await page.waitForTimeout(100);
    expectStableGeometry(await rowGeometry(page, targetId), unpinnedBaseline, `${width} unpinned saved notice`);
    await page.waitForTimeout(4300);
    expectStableGeometry(await rowGeometry(page, targetId), unpinnedBaseline, `${width} unpinned notice expired`);
    await page.unrouteAll({ behavior: "wait" });

    // The editable number occupies the same box as the resting count.
    const restingControls = unpinnedBaseline.controls;
    await row.locator(".deck-entry-quantity-trigger").click();
    const input = row.locator(".deck-entry-quantity-input");
    await expect(input).toBeVisible();
    const editing = await rowGeometry(page, targetId);
    expect(Math.abs(editing.rowHeight - unpinnedBaseline.rowHeight)).toBeLessThanOrEqual(1);
    expect(editing.controls).toHaveLength(restingControls.length);
    for (let index = 0; index < editing.controls.length; index += 1) {
      expect(
        Math.abs(editing.controls[index]!.x - restingControls[index]!.x),
        `editor control ${index} x`,
      ).toBeLessThanOrEqual(1);
      expect(
        Math.abs(editing.controls[index]!.y - restingControls[index]!.y),
        `editor control ${index} y`,
      ).toBeLessThanOrEqual(1);
    }
    await input.press("Escape");
    await expect(row.locator(".deck-entry-quantity-trigger")).toBeVisible();

    // A failed write keeps the draft and error visible without moving the row.
    await page.route(/\/api\/decks\/[^/]+\/versions$/, async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      return route.fulfill({ status: 500, json: { error: "Stable layout fixture failure" } });
    });
    await activateQuantity(row.getByRole("button", { name: `Increase ${target} quantity` }));
    const failure = page.locator(".deck-save-failure");
    await expect(failure).toContainText("Stable layout fixture failure");
    await expect(failure).toContainText("Your edits are still here.");
    await expect(page.locator("[data-save-state]")).toHaveAttribute("data-save-state", "failed");
    // The sticky failure banner adds its own row above the deck; only the deck below must hold still.
    expectStableGeometry(await rowGeometry(page, targetId), unpinnedBaseline, `${width} failed save`, {
      ignoreDocumentHeight: true,
      ignoreRowTop: true,
    });
    await page.unrouteAll({ behavior: "wait" });
    await failure.getByRole("button", { name: "Retry" }).click();
    await expect(page.locator("[data-save-state]")).toHaveAttribute("data-save-state", "idle", { timeout: 10000 });

    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
    expect((await scan(page)).violations).toEqual([]);
  }
});

test("Remove card removes the whole chosen entry, including a Commander, in one Undo @mobile", async ({
  page,
}, testInfo) => {
  const commanderId = randomUUID();
  const tongueEnglishId = randomUUID();
  const tongueJapaneseId = randomUUID();
  const art2MainboardId = randomUUID();
  const art2SideboardId = randomUUID();
  const deckId = await seedDeck(page, `Remove card ${testInfo.project.name} ${Date.now().toString(36)}`, [
    {
      entryId: commanderId,
      name: "Fixture Art 01",
      quantity: 1,
      board: "commander",
      oracleId: artOracleId,
      printingId: artPrintingId,
    },
    {
      entryId: tongueEnglishId,
      name: "Fixture Tongue",
      quantity: 3,
      board: "mainboard",
      oracleId: tongueOracleId,
      printingId: tongueEnglishPrintingId,
    },
    {
      entryId: tongueJapaneseId,
      name: "Fixture Tongue",
      quantity: 2,
      board: "mainboard",
      oracleId: tongueOracleId,
      printingId: tongueJapanesePrintingId,
    },
    {
      entryId: art2MainboardId,
      name: "Fixture Art 02",
      quantity: 1,
      board: "mainboard",
      oracleId: art2OracleId,
      printingId: art2PrintingId,
    },
    {
      entryId: art2SideboardId,
      name: "Fixture Art 02",
      quantity: 1,
      board: "sideboard",
      oracleId: art2OracleId,
      printingId: art2PrintingId,
    },
  ]);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`/#decks/${deckId}`);
  await openEditableList(page);
  await expect(page.locator(".deck-content")).toBeVisible();
  const row = (entryId: string) => page.locator(`[data-entry-id="${entryId}"]`);
  await expect(row(tongueEnglishId)).toHaveCount(1);
  const rowHeightBeforeRemoval = (await row(tongueEnglishId).boundingBox())!.height;
  await row(tongueEnglishId).evaluate((element) => element.scrollIntoView({ behavior: "instant", block: "center" }));
  const scrollBeforeRemoval = await page.evaluate(() => window.scrollY);

  // Keyboard path: End reaches the red last action; activation removes this entry only.
  await row(tongueEnglishId).click({ button: "right" });
  const menu = page.getByRole("menu", { name: "Fixture Tongue actions" });
  await expect(menu.getByRole("menuitem").last()).toHaveText("Remove card");
  expect(await menu.getByRole("menuitem").last().getAttribute("class")).toContain("deck-context-menu-remove");
  await page.keyboard.press("End");
  await expect(menu.getByRole("menuitem").last()).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(row(tongueEnglishId)).toHaveCount(0);
  await expect(row(tongueJapaneseId)).toHaveCount(1);
  await expect(row(commanderId)).toHaveCount(1);
  await expect(row(art2SideboardId)).toHaveCount(1);
  await expect(page.locator(".deck-save-state")).toHaveText("All changes saved", { timeout: 10000 });

  // Focus lands on a remaining row control and preventScroll keeps the list in place.
  const focusState = await page.evaluate((removedId) => {
    const active = document.activeElement;
    const rect = active?.getBoundingClientRect();
    return {
      onRemainingRow: Boolean(active?.closest(".deck-entry-row, .deck-commander-slot")),
      stillOnRemovedRow: active === document.querySelector(`[data-entry-id="${removedId}"]`),
      inViewport: Boolean(rect && rect.top >= 0 && rect.bottom <= window.innerHeight),
    };
  }, tongueEnglishId);
  expect(focusState.onRemainingRow).toBe(true);
  expect(focusState.stillOnRemovedRow).toBe(false);
  expect(focusState.inViewport).toBe(true);
  expect(Math.abs((await page.evaluate(() => window.scrollY)) - scrollBeforeRemoval)).toBeLessThanOrEqual(
    rowHeightBeforeRemoval,
  );

  const saved = (await (await page.request.get(`/api/decks/${deckId}`)).json()) as {
    document: { version: { entries: Array<{ entryId: string; quantity: number; printing: { printingId?: string } }> } };
  };
  expect(saved.document.version.entries.some((entry) => entry.entryId === tongueEnglishId)).toBe(false);
  expect(saved.document.version.entries.find((entry) => entry.entryId === tongueJapaneseId)?.quantity).toBe(2);
  expect(saved.document.version.entries.find((entry) => entry.entryId === tongueJapaneseId)?.printing.printingId).toBe(
    tongueJapanesePrintingId,
  );

  // One Undo restores all three copies and the exact printing, leaving other entries alone.
  await page.getByRole("button", { name: "Undo deck change" }).click();
  await expect(row(tongueEnglishId)).toHaveCount(1);
  await expect(row(tongueEnglishId).locator(".deck-entry-live-quantity")).toHaveText("3");
  await expect(row(tongueJapaneseId)).toHaveCount(1);
  await expect(page.locator(".deck-save-state")).toHaveText("All changes saved", { timeout: 10000 });

  // A Commander removal leaves the empty Commander slot and keeps focus on a live row.
  await row(commanderId).click({ button: "right" });
  const commanderMenu = page.getByRole("menu", { name: "Fixture Art 01 actions" });
  await expect(commanderMenu.getByRole("menuitem", { name: "Remove card", exact: true })).toBeVisible();
  await commanderMenu.getByRole("menuitem", { name: "Remove card", exact: true }).click();
  await expect(row(commanderId)).toHaveCount(0);
  const chooseCommander = page.getByRole("button", { name: "Choose commander", exact: true });
  await expect(chooseCommander).toBeVisible();
  expect(
    await page.evaluate(() => Boolean(document.activeElement?.closest(".deck-entry-row, .deck-commander-slot"))),
  ).toBe(true);
  await expect(page.locator(".deck-save-state")).toHaveText("All changes saved", { timeout: 10000 });
  await page.getByRole("button", { name: "Undo deck change" }).click();
  await expect(row(commanderId)).toHaveCount(1);
  await expect(page.locator(".deck-save-state")).toHaveText("All changes saved", { timeout: 10000 });

  // A stale menu cannot remove a row that another edit already removed.
  await row(art2MainboardId).click({ button: "right" });
  const staleMenu = page.getByRole("menu", { name: "Fixture Art 02 actions" });
  await page.evaluate(
    (entryId) =>
      document.querySelector<HTMLButtonElement>(`[data-entry-id="${entryId}"] button[aria-label^="Decrease"]`)?.click(),
    art2MainboardId,
  );
  await expect(row(art2MainboardId)).toHaveCount(0);
  await expect(page.locator(".deck-save-state")).toHaveText("All changes saved", { timeout: 10000 });
  const versionsBeforeStale = (await (await page.request.get(`/api/decks/${deckId}/versions`)).json()) as {
    versions: unknown[];
  };
  const undoBeforeStale = await chip(page).textContent();
  await staleMenu.getByRole("menuitem", { name: "Remove card", exact: true }).click();
  await expect(chip(page)).toHaveText(undoBeforeStale ?? "");
  await expect(page.locator(".deck-message")).toContainText("This card is no longer in the active deck.");
  const versionsAfterStale = (await (await page.request.get(`/api/decks/${deckId}/versions`)).json()) as {
    versions: unknown[];
  };
  expect(versionsAfterStale.versions.length).toBe(versionsBeforeStale.versions.length);
  await page.locator(".deck-message").getByRole("button", { name: "Dismiss" }).click();

  // A failed remove keeps its draft and failure reason, and Retry commits it once.
  await page.route(/\/api\/decks\/[^/]+\/versions$/, async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    return route.fulfill({ status: 500, json: { error: "Remove fixture failure" } });
  });
  await row(tongueJapaneseId).click({ button: "right" });
  await page
    .getByRole("menu", { name: "Fixture Tongue actions" })
    .getByRole("menuitem", { name: "Remove card", exact: true })
    .click();
  await expect(row(tongueJapaneseId)).toHaveCount(0);
  await expect(page.locator(".deck-save-failure")).toContainText("Remove fixture failure");
  await expect(page.getByRole("button", { name: "Undo deck change" })).toHaveAttribute("aria-disabled", "true");
  await page.unrouteAll({ behavior: "wait" });
  await page.locator(".deck-save-failure").getByRole("button", { name: "Retry" }).click();
  await expect(page.locator(".deck-save-state")).toHaveText("All changes saved", { timeout: 10000 });
  await expect(row(tongueJapaneseId)).toHaveCount(0);

  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
  // The pinned deck name fades in when the title scrolls away; a scan mid-fade reads a false contrast.
  await page.evaluate(() => Promise.all(document.getAnimations().map((animation) => animation.finished)));
  expect((await scan(page)).violations).toEqual([]);
});

test("pinned stats reserve facts-refresh geometry and maximum quantity width @mobile", async ({ page }, testInfo) => {
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    const deckId = await seedDeck(page, `Facts layout ${width} ${testInfo.project.name} ${Date.now()}`, [
      { name: "Fixture Art 01", quantity: 10000, board: "mainboard", oracleId: artOracleId, printingId: artPrintingId },
    ]);
    await page.goto(`/#decks/${deckId}`);
    await openEditableList(page);
    const trigger = page.locator(".deck-header-actions .deck-stats-trigger");
    await trigger.click();
    const pinned = page.locator(".deck-stats-pinned");
    await expect(pinned).toBeVisible();
    const quantity = page.locator(".deck-entry-quantity-trigger").first();
    const resting = await quantity.boundingBox();
    await page.locator(".deck-entry-row").first().hover();
    await activateQuantity(quantity);
    const input = page.locator(".deck-entry-quantity-input");
    await expect(input).toHaveValue("10000");
    const editing = await input.boundingBox();
    expect(Math.abs(editing!.width - resting!.width)).toBeLessThanOrEqual(1);
    await input.press("Escape");
    const before = await pinned.boundingBox();
    const headerBefore = await trigger.boundingBox();
    const physicalBefore = await page.locator(".deck-physical-slot").boundingBox();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const factsPattern = /\/api\/decks\/[^/]+\/versions\/[^/]+\/facts$/;
    await page.route(factsPattern, async (route) => {
      const response = await route.fetch();
      await gate;
      await route.fulfill({ response });
    });
    await page.getByRole("searchbox", { name: "Search cards to add" }).fill("Fixture Art 02");
    await page
      .getByRole("group", { name: "Card search results" })
      .getByRole("button", { name: "Fixture Art 02", exact: true })
      .click();
    await expect(pinned).toHaveAttribute("aria-busy", "true");
    // D127: the pinned strip shows its loading state, not a gap count.
    await expect(pinned).toContainText("Updating catalog facts…");
    await expect(page.locator("[data-save-state]")).toHaveAttribute("data-save-state", "idle", { timeout: 10000 });
    expect(Math.abs((await pinned.boundingBox())!.height - before!.height)).toBeLessThanOrEqual(1);
    release();
    await expect(pinned).toHaveAttribute("aria-busy", "false");
    expect(Math.abs((await pinned.boundingBox())!.height - before!.height)).toBeLessThanOrEqual(1);
    expect((await trigger.boundingBox())!.height).toBe(headerBefore!.height);
    expect((await page.locator(".deck-physical-slot").boundingBox())!.height).toBe(physicalBefore!.height);
    await page.unroute(factsPattern);
    await page.route(factsPattern, (route) => route.fulfill({ status: 503, json: { error: "Facts fixture failure" } }));
    await activateQuantity(page.getByRole("button", { name: "Increase Fixture Art 02 quantity" }));
    await expect(pinned).toContainText("Could not load card facts.");
    await expect(pinned).toHaveAttribute("aria-busy", "false");
    expect(Math.abs((await pinned.boundingBox())!.height - before!.height)).toBeLessThanOrEqual(1);
    await page.unroute(factsPattern);
    await page.route(/\/api\/decks\/[^/]+\/versions$/, (route) =>
      route.request().method() === "POST"
        ? route.fulfill({ status: 500, json: { error: "Pinned save failure" } })
        : route.continue(),
    );
    await activateQuantity(page.getByRole("button", { name: "Increase Fixture Art 02 quantity" }));
    await expect(page.locator("[data-save-state]")).toHaveAttribute("data-save-state", "failed");
    await expect(pinned).toHaveAttribute("aria-busy", "false");
    await expect(pinned).not.toContainText("Updating catalog facts…");
    await page.unrouteAll({ behavior: "wait" });
    await page.locator(".deck-save-failure").getByRole("button", { name: "Retry" }).click();
    await expect(page.locator("[data-save-state]")).toHaveAttribute("data-save-state", "idle");
    expect((await scan(page)).violations).toEqual([]);
  }
});

test("Remove at narrow viewport skips offscreen and inert controls @mobile", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const only = await seedDeck(page, `Only Commander ${testInfo.project.name} ${Date.now()}`, [
    { name: "Fixture Art 01", quantity: 1, board: "commander", oracleId: artOracleId, printingId: artPrintingId },
  ]);
  await page.goto(`/#decks/${only}`);
  await openEditableList(page);
  await page.locator(".deck-entry-row").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Remove card", exact: true }).click();
  await expect(page.locator(".decks-screen--detail")).toBeFocused();
  await settleBuildDraft(page); // leaving a dirty draft would ask first
  const { entries } = longDeckEntries();
  const deckId = await seedDeck(page, `Bottom focus ${testInfo.project.name} ${Date.now()}`, entries);
  await page.goto(`/#decks/${deckId}`);
  await openEditableList(page);
  const rows = page.locator(".deck-entry-row[data-entry-id]");
  const row = rows.nth(12);
  const targetId = await row.getAttribute("data-entry-id");
  const nextId = await rows.nth(13).getAttribute("data-entry-id");
  await row.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    window.scrollBy({ top: rect.bottom - innerHeight + 5, behavior: "instant" });
  });
  const nextBox = await page.locator(`[data-entry-id="${nextId}"]`).boundingBox();
  expect(nextBox!.y + nextBox!.height).toBeGreaterThan(844);
  const scrollBefore = await page.evaluate(() => scrollY);
  await row.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Remove card", exact: true }).click();
  await expect(page.locator(`[data-entry-id="${targetId}"]`)).toHaveCount(0);
  await expect
    .poll(() =>
      page.evaluate(() => {
        const active = document.activeElement as HTMLElement;
        if (active.matches(".decks-screen--detail")) return true;
        const rect = active.getBoundingClientRect();
        return (
          !active.matches(":disabled") &&
          !active.closest("[inert], [hidden]") &&
          rect.top >= 0 &&
          rect.bottom <= innerHeight
        );
      }),
    )
    .toBe(true);
  expect(await page.evaluate(() => scrollY)).toBe(scrollBefore);
  await settleBuildDraft(page); // leaving a dirty draft would ask first
  const collectionDeck = await seedDeck(page, `Inert focus ${testInfo.project.name} ${Date.now()}`, entries);
  await page.goto(`/#decks/${collectionDeck}`);
  await openEditableList(page);
  await page.getByRole("button", { name: "Collection", exact: true }).click();
  const inertRow = page.locator(".deck-entry-row[data-entry-id]").nth(12);
  const inertId = await inertRow.getAttribute("data-entry-id");
  await inertRow.scrollIntoViewIfNeeded();
  await expect(inertRow.locator(".deck-entry-edit-controls")).toHaveAttribute("inert", "");
  await inertRow.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Remove card", exact: true }).click();
  await expect(page.locator(`[data-entry-id="${inertId}"]`)).toHaveCount(0);
  await expect
    .poll(() =>
      page.evaluate(() => {
        const active = document.activeElement as HTMLElement;
        const box = active.getBoundingClientRect();
        return (
          !active.closest("[inert], [hidden]") &&
          !active.matches(":disabled") &&
          (active.matches(".decks-screen--detail") || (box.top >= 0 && box.bottom <= innerHeight))
        );
      }),
    )
    .toBe(true);
});

async function menuRegressionDeck(page: Page, title: string) {
  const deckId = await seedDeck(page, title, [
    { name: "Fixture Art 01", quantity: 1, board: "mainboard", oracleId: artOracleId, printingId: artPrintingId },
    { name: "Fixture Art 02", quantity: 1, board: "mainboard", oracleId: art2OracleId, printingId: art2PrintingId },
    { name: "Fixture Art 10", quantity: 1, board: "mainboard", oracleId: art10OracleId, printingId: art10PrintingId },
  ]);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`/#decks/${deckId}`);
  await openEditableList(page);
  // Finish the deck-opening smooth scroll before testing menu dismissal and focus.
  await page.evaluate(() => {
    document.documentElement.style.scrollBehavior = "auto";
    window.scrollTo({ top: 0, behavior: "instant" });
  });
}

test("deck instant menu keeps scroll when dismissed from a partly visible row", async ({ page }, testInfo) => {
  await menuRegressionDeck(page, `Scroll menu ${testInfo.project.name}`);
  const row = page.locator(".deck-entry-row").filter({ hasText: "Fixture Art 01" }).first();
  await row.evaluate((element) => {
    document.body.style.minHeight = "3000px";
    window.scrollTo(
      0,
      element.getBoundingClientRect().top + window.scrollY + element.getBoundingClientRect().height / 2,
    );
  });
  const before = await page.evaluate(() => window.scrollY);
  await row.dispatchEvent("contextmenu", { button: 2, clientX: 200, clientY: 100 });
  const menu = page.getByRole("menu", { name: "Fixture Art 01 actions" });
  await expect(menu).toBeVisible();
  await menu.dispatchEvent("contextmenu", { button: 2 });
  await expect(menu).toHaveCount(0);
  expect(await page.evaluate(() => window.scrollY)).toBe(before);
});

test("deck instant menu stays open when keyboard focus has just scrolled the page", async ({ page }, testInfo) => {
  await menuRegressionDeck(page, `Focus menu ${testInfo.project.name}`);
  const row = page.locator(".deck-entry-row").filter({ hasText: "Fixture Art 01" }).first();
  await row.evaluate(async (element) => {
    document.documentElement.style.scrollBehavior = "";
    document.body.style.minHeight = "3000px";
    const far = document.body.appendChild(document.createElement("button"));
    far.style.cssText = "position: absolute; top: 2000px";
    far.focus();
    // A page that glides to the focus is still moving after three frames, and that scroll closed the menu.
    for (let frame = 0; frame < 3; frame += 1) await new Promise(requestAnimationFrame);
    element.dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: 200, clientY: 100 }),
    );
  });
  await page.waitForTimeout(600);
  await expect(page.getByRole("menu", { name: "Fixture Art 01 actions" })).toBeVisible();
});

test("deck instant menu opens at each stack card click", async ({ page }, testInfo) => {
  await menuRegressionDeck(page, `Stack menu ${testInfo.project.name}`);
  await page.getByRole("combobox", { name: "View", exact: true }).selectOption("stacks");
  const cards = page
    .locator(".card-stack")
    .filter({ has: page.getByRole("button", { name: /View Fixture Art 01 card details/ }) })
    .locator(".card-stack-item");
  expect(await cards.count()).toBeGreaterThan(1);
  await page.evaluate(() => {
    document.body.style.minHeight = "3000px";
  });
  for (const card of await cards.all()) {
    await card.evaluate((element) => window.scrollTo(0, element.getBoundingClientRect().top + window.scrollY - 150));
    const box = (await card.boundingBox())!;
    const x = box.x + 20;
    const y = box.y + 8;
    await page.mouse.click(x, y, { button: "right" });
    const menu = page.getByRole("menu");
    await expect(menu).toBeVisible();
    const menuBox = (await menu.boundingBox())!;
    expect(Math.abs(menuBox.x - x)).toBeLessThanOrEqual(8);
    expect(Math.abs(menuBox.y - y)).toBeLessThanOrEqual(8);
    // The invoked Build card stays fully open while its menu owns focus (#1244).
    await expect(card).toHaveAttribute("data-open", "true");
    // Moving to the fixed menu leaves the stack; the card must not collapse and lose its place.
    await page.mouse.move(menuBox.x + menuBox.width / 2, menuBox.y + menuBox.height / 2);
    await expect(card).toHaveAttribute("data-open", "true");
    await page.keyboard.press("Escape");
    // Escape releases the pin; the focused card stays open, then the pointer's leave closes it.
    await page.mouse.move(x, y);
    await expect(card).toHaveAttribute("data-open", "true");
    await page.mouse.move(0, 0);
    await expect(card).not.toHaveAttribute("data-open");
  }
});

test("deck instant menu keeps its stack card revealed through the printing picker and expanded view", async ({
  page,
}, testInfo) => {
  await menuRegressionDeck(page, `Stack overlays ${testInfo.project.name}`);
  await page.getByRole("combobox", { name: "View", exact: true }).selectOption("stacks");
  const board = page.getByRole("region", { name: "Mainboard", exact: true });
  const stackCard = (name: string) =>
    board
      .locator(".card-stack-item")
      .filter({ has: page.getByRole("button", { name: new RegExp(`^View ${name} card details`) }) })
      .first();

  // The menu closes before its printing picker opens; the picker still holds the card revealed.
  const pickerCard = stackCard("Fixture Art 01");
  await pickerCard.locator(".card-stack-card").click({ button: "right" });
  await page
    .getByRole("menu", { name: "Fixture Art 01 actions" })
    .getByRole("menuitem", { name: "Change printing…" })
    .click();
  const picker = page.getByRole("dialog", { name: "Change printing" });
  await expect(picker).toBeVisible();
  await page.mouse.move(0, 0);
  await expect(pickerCard).toHaveAttribute("data-open", "true");
  await page.keyboard.press("Escape");
  await expect(picker).toBeHidden();
  // Closing the picker releases the pin; with hover and focus gone the card closes.
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.mouse.move(0, 0);
  await expect(pickerCard).not.toHaveAttribute("data-open");

  // The expanded view holds the card after the pointer leaves for the overlay.
  const first = stackCard("Fixture Art 01");
  const second = stackCard("Fixture Art 02");
  await first.locator(".card-stack-card").click();
  const preview = page.locator("dialog.card-view");
  await expect(preview).toBeVisible();
  await page.mouse.move(0, 0);
  await expect(first).toHaveAttribute("data-open", "true");
  // The view's next card moves the pin with it.
  await preview.getByRole("button", { name: "Next card" }).click();
  await expect(second).toHaveAttribute("data-open", "true");
  await expect(first).not.toHaveAttribute("data-open");
  // Closing the view releases the pin; with hover and focus gone the card closes.
  await page.keyboard.press("Escape");
  await expect(preview).toBeHidden();
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.mouse.move(0, 0);
  await expect(second).not.toHaveAttribute("data-open");
});

test("deck instant menu clamps at the viewport edge without scrolling", async ({ page }, testInfo) => {
  await menuRegressionDeck(page, `Edge menu ${testInfo.project.name}`);
  const row = page.locator(".deck-entry-row").filter({ hasText: "Fixture Art 01" }).first();
  const before = await page.evaluate(() => window.scrollY);
  await row.evaluate((element) =>
    element.dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: 1278, clientY: 898 }),
    ),
  );
  const menu = page.getByRole("menu", { name: "Fixture Art 01 actions" });
  await expect(menu).toBeVisible();
  const box = await menu.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
  });
  // The original menu measured 328 px on the same fixture.
  expect(box.height).toBeLessThan(328);
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(1280);
  expect(box.y + box.height).toBeLessThanOrEqual(900);
  expect(await page.evaluate(() => window.scrollY)).toBe(before);
});

test("deck instant menu keyboard anchor and outside dismissal", async ({ page }, testInfo) => {
  await menuRegressionDeck(page, `Keyboard menu ${testInfo.project.name}`);
  const row = page.locator(".deck-entry-row").filter({ hasText: "Fixture Art 01" }).first();
  await row.locator("button").first().focus();
  const rowBox = (await row.boundingBox())!;
  await page.keyboard.press("Shift+F10");
  const menu = page.getByRole("menu", { name: "Fixture Art 01 actions" });
  await expect(menu).toBeVisible();
  const box = (await menu.boundingBox())!;
  expect(Math.abs(box.x - (rowBox.x + 12))).toBeLessThanOrEqual(8);
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await row.locator("button").first().focus();
  await page.keyboard.press("Shift+F10");
  await expect(menu).toBeVisible();
  await page.mouse.click(5, 5);
  await expect(menu).toHaveCount(0);
});

test("saved-deck row menu moves every eligible card to commander and never replaces from the command zone @mobile", async ({
  page,
}, testInfo) => {
  const deckId = await seedDeck(page, `Commander eligibility ${testInfo.project.name}`, [
    { name: "Zone Test", quantity: 1, board: "commander", oracleId: zoneOracleId, printingId: zonePrintingId },
    {
      name: "Permission Test",
      quantity: 1,
      board: "commander",
      oracleId: permissionOracleId,
      printingId: permissionPrintingId,
    },
    { name: "Legend Test", quantity: 1, board: "mainboard", oracleId: legendOracleId, printingId: legendPrintingId },
    {
      name: "Permission Test",
      quantity: 1,
      board: "mainboard",
      oracleId: permissionOracleId,
      printingId: permissionPrintingId,
    },
    { name: "Partner Test", quantity: 1, board: "mainboard", oracleId: partnerOracleId, printingId: partnerPrintingId },
    { name: "Fixture Art 01", quantity: 1, board: "mainboard", oracleId: artOracleId, printingId: artPrintingId },
  ]);
  await page.goto(`/#decks/${deckId}`);
  await expect(page.locator('section[aria-label="Mainboard"] .deck-entry-row').first()).toBeVisible();

  const row = (board: "Mainboard" | "Commander", name: string) =>
    page.locator(`section[aria-label="${board}"] .deck-entry-row`).filter({ hasText: name });
  const openMenu = async (target: ReturnType<typeof row>, name: string) => {
    await target.click({ button: "right" });
    const menu = page.getByRole("menu", { name: `${name} actions` });
    await expect(menu).toBeVisible();
    return menu;
  };

  for (const name of ["Legend Test", "Permission Test", "Partner Test"]) {
    const menu = await openMenu(row("Mainboard", name), name);
    await expect(menu.getByRole("menuitem", { name: "Move to commander", exact: true })).toBeVisible();
    await menu.getByRole("menuitem", { name: "Move to…" }).click();
    await expect(menu.getByRole("menuitem", { name: "Commander", exact: true })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
  }

  // A non-legendary creature has no commander item and no replace path.
  const plain = await openMenu(row("Mainboard", "Fixture Art 01"), "Fixture Art 01");
  await expect(plain.getByRole("menuitem", { name: "Move to commander", exact: true })).toHaveCount(0);
  await expect(plain.getByRole("menuitem", { name: "Replace as Commander", exact: true })).toHaveCount(0);
  await page.keyboard.press("Escape");

  // A card already in the command zone shows no replace item even with other commanders present.
  const inZone = await openMenu(row("Commander", "Permission Test"), "Permission Test");
  await expect(inZone.getByRole("menuitem", { name: "Replace as Commander", exact: true })).toHaveCount(0);
  await expect(inZone.getByRole("menuitem", { name: "Move to commander", exact: true })).toHaveCount(0);
  await page.keyboard.press("Escape");

  const legend = await openMenu(row("Mainboard", "Legend Test"), "Legend Test");
  await legend.getByRole("menuitem", { name: "Move to commander", exact: true }).click();
  await expect(
    page.locator('section[aria-label="Commander"] .deck-entry-row').filter({ hasText: "Legend Test" }),
  ).toHaveCount(1);
  await expect(chip(page)).toContainText("Moved Legend Test to Commander");
  await expect(page.locator(".deck-save-state")).toHaveText("All changes saved", { timeout: 10000 });
  expect((await scan(page)).violations).toEqual([]);
});
