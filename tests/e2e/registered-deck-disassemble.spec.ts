import AxeBuilder from "@axe-core/playwright";
import { randomUUID } from "node:crypto";
import { expect, type Locator, type Page, test } from "@playwright/test";

const AYLI = "Ayli, Eternal Pilgrim";
const BRAKK = "Brakk, the Fist of Progress";
const CIRI = "Ciri, the Shadow";
const DINA = "Dina, Soul Steeper";
const REFUSAL = "This deck is in your collection. You need to disassemble it first.";
const MISSING_ORACLE = "40000000-0000-4000-8000-000000000006";
const MISSING_PRINTING = "50000000-0000-4000-8000-000000000006";

async function writeHeaders(page: Page) {
  const health = (await (await page.request.get("/api/health")).json()) as { writeToken: string };
  return { Origin: new URL(test.info().project.use.baseURL ?? "").origin, "x-mtg-tool-write-token": health.writeToken };
}

function missingEntry() {
  return {
    entryId: randomUUID(),
    board: "mainboard",
    quantity: 1,
    name: "Unfiled Absence",
    identity: { state: "known", oracleId: MISSING_ORACLE },
    printing: { state: "printing", printingId: MISSING_PRINTING, finish: { state: "exact", value: "nonfoil" } },
  };
}

async function appendMissingEntry(
  page: Page,
  deckId: string,
  existing: { document: unknown; catalogReview?: unknown },
) {
  const document = existing.document as {
    version: { versionId: string; entries: unknown[] };
  };
  const response = await page.request.post(`/api/decks/${deckId}/versions`, {
    headers: await writeHeaders(page),
    data: {
      document: {
        ...(existing.document as Record<string, unknown>),
        version: { ...document.version, entries: [...document.version.entries, missingEntry()] },
      },
      expectedActiveVersionId: document.version.versionId,
      ...(existing.catalogReview ? { expectedCatalogReview: existing.catalogReview } : {}),
    },
  });
  expect(response.ok(), await response.text()).toBe(true);
  return (await response.json()).document as { deckId: string };
}

function collectionAxe(page: Page) {
  return new AxeBuilder({ page }).include("#deck-collection-panel").include(".deck-content");
}

async function expectCollectionAxeClean(page: Page) {
  const results = await collectionAxe(page).analyze();
  expect(
    results.violations.filter(({ impact }) => impact === "serious" || impact === "critical"),
    JSON.stringify(results.violations.map(({ id, impact }) => ({ id, impact }))),
  ).toEqual([]);
}

test("copy-owned overview reuses deck tiles and lists register-only locations @mobile", async ({ page }) => {
  test.setTimeout(120_000);
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    await page.goto("/#collection");
    await expect(page.locator("#collection-overview-title")).toBeVisible();
    const switchGroup = page.getByRole("group", { name: "Collection locations" });
    await switchGroup.getByRole("button", { name: "Decks", exact: true }).click();
    const tiles = page.locator(".collection-overview-deck-tile");
    await expect(tiles.first()).toBeVisible();
    expect(await tiles.count()).toBeGreaterThanOrEqual(4);
    await expect(tiles.first()).toHaveClass(/deck-tile/u);
    await expect(tiles.first().locator(".deck-tile-title")).toBeVisible();
    // The registered list carries no per-deck price.
    await expect(page.locator(".collection-overview-deck-tile .collection-overview-totals")).toHaveCount(0);
    const results = await new AxeBuilder({ page }).include(".collection-page").analyze();
    expect(
      results.violations.filter(({ impact }) => impact === "serious" || impact === "critical"),
      JSON.stringify(results.violations.map(({ id, impact }) => ({ id, impact }))),
    ).toEqual([]);
  }
});

test("only a registered deck carries the missing-entry collection-x marker @mobile", async ({ page }) => {
  test.setTimeout(120_000);
  const ayli = (await (await page.request.get("/api/decks/10000000-0000-4000-8000-000000000001")).json()) as {
    document: unknown;
    catalogReview?: unknown;
  };
  await appendMissingEntry(page, "10000000-0000-4000-8000-000000000001", ayli);

  const directory = (await (await page.request.get("/api/decks")).json()) as { catalogReview?: unknown };
  const created = await page.request.post("/api/decks", {
    headers: await writeHeaders(page),
    data: {
      title: `Marker unregistered ${randomUUID().slice(0, 8)}`,
      ...(directory.catalogReview ? { expectedCatalogReview: directory.catalogReview } : {}),
    },
  });
  expect(created.ok(), await created.text()).toBe(true);
  const createdBody = (await created.json()) as { document: { deckId: string }; catalogReview?: unknown };
  await appendMissingEntry(page, createdBody.document.deckId, createdBody);

  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    await page.goto("/#decks/10000000-0000-4000-8000-000000000001");
    await expect(page.locator("#decks-title")).toContainText(AYLI);
    const toggle = page.getByRole("button", { name: "Collection", exact: true });
    if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click();
    await expect(page.locator("#deck-collection-panel")).toBeVisible();
    await expect(page.getByRole("button", { name: "Edit registration", exact: true })).toBeVisible();
    const marker = page.getByRole("button", {
      name: /^Unfiled Absence: not in my collection, deck is registered/,
    });
    await expect(marker).toBeVisible();
    await expect(marker.locator('[data-icon="close"]')).toBeVisible();
    await expectCollectionAxeClean(page);
  }

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/#decks/${createdBody.document.deckId}`);
  await expect(page.locator("#decks-title")).toContainText("Marker unregistered");
  await page.getByRole("button", { name: "Collection", exact: true }).click();
  await expect(page.getByRole("button", { name: "Register deck", exact: true })).toBeVisible();
  await expect(page.locator("#deck-collection-panel")).toBeVisible();
  await expect(
    page.getByRole("button", { name: /^Unfiled Absence: not in my collection, deck is registered/ }),
  ).toHaveCount(0);
  await expect(page.getByRole("button", { name: /^Unfiled Absence: Not in collection/ })).toBeVisible();
  await expectCollectionAxeClean(page);
});

function deckTile(page: Page, title: string): Locator {
  return page.locator(".deck-tile").filter({ hasText: title });
}

async function openDelete(page: Page, title: string) {
  await expect(deckTile(page, title)).toBeVisible();
  const wrap = page.locator(".deck-tile-wrap").filter({ has: deckTile(page, title) });
  await wrap.locator(".deck-box-menu__trigger").click();
  await page.getByRole("menuitem", { name: "Delete", exact: true }).click();
}

async function expectAxeClean(page: Page) {
  const results = await new AxeBuilder({ page }).include("dialog.sheet").analyze();
  expect(
    results.violations.filter(({ impact }) => impact === "serious" || impact === "critical"),
    JSON.stringify(results.violations.map(({ id, impact }) => ({ id, impact }))),
  ).toEqual([]);
}

async function expectContainedFocus(page: Page, dialog: Locator) {
  await dialog.getByRole("button", { name: "Cancel", exact: true }).focus();
  for (let index = 0; index < 10; index += 1) {
    await page.keyboard.press("Tab");
    expect(await dialog.evaluate((node) => node.contains(document.activeElement))).toBe(true);
  }
}

async function binders(page: Page) {
  const response = await page.request.get("/api/collection/named/collections");
  expect(response.ok()).toBe(true);
  const body = (await response.json()) as {
    state: string;
    collections: Array<{ collectionId: string; displayName: string; totalQuantity: number }>;
  };
  expect(body.state).toBe("available");
  return body.collections;
}

async function registeredDecks(page: Page) {
  const body = (await (await page.request.get("/api/registered-decks")).json()) as {
    state: string;
    decks: Array<{ deckId: string; copyCount: number }>;
  };
  expect(body.state).toBe("available");
  return body.decks;
}

async function expectDeckRemoved(page: Page, title: string) {
  await expect(deckTile(page, title)).toHaveCount(0, { timeout: 15_000 });
}

test("registered-deck Delete keeps the two-step disassemble flow at 1280 and 390 @mobile", async ({ page }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto("/#decks");
  await expect(page.locator(".deck-library")).toBeVisible();

  // Delete is refused before any write, with the plain text and the card badge.
  await openDelete(page, AYLI);
  let dialog = page.getByRole("dialog", { name: `Delete ${AYLI}` });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText(`Delete “${AYLI}”?`, { exact: true })).toBeVisible();
  await expect(dialog.getByText(REFUSAL, { exact: true })).toBeVisible();
  await expect(dialog.locator(".sheet-pill")).toHaveText("2 cards");
  await expect(dialog.getByRole("button", { name: "Cancel", exact: true })).toBeEnabled();
  await expect(dialog.getByRole("button", { name: "Disassemble", exact: true })).toBeEnabled();
  await expect(dialog.getByRole("button", { name: "Delete", exact: true })).toHaveCount(0);
  await expectAxeClean(page);
  await expectContainedFocus(page, dialog);
  // Escape closes without a write.
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  expect((await registeredDecks(page)).some((deck) => deck.copyCount === 2)).toBe(true);

  await openDelete(page, AYLI);
  dialog = page.getByRole("dialog", { name: `Delete ${AYLI}` });
  await dialog.getByRole("button", { name: "Disassemble", exact: true }).click();
  dialog = page.getByRole("dialog", { name: "Disassemble deck" });
  await expect(dialog.getByText(`${AYLI} (2 cards)`, { exact: true })).toBeVisible();
  const move = dialog.getByRole("button", { name: /^Move cards/ });
  const rebuild = dialog.getByRole("button", { name: /^Build a new deck/ });
  const deleteCards = dialog.getByRole("button", { name: /^Delete cards/ });
  await expect(move).toBeVisible();
  await expect(rebuild).toBeVisible();
  await expect(rebuild).toContainText("missing entries are not carried over");
  await expect(deleteCards).toBeVisible();
  // Delete cards is the red choice.
  await expect(deleteCards).toHaveClass(/sheet-option--danger/u);
  await expectAxeClean(page);
  await move.click();

  // No binder exists: our adaptation creates Unfiled in the same transaction.
  dialog = page.getByRole("dialog", { name: "Move cards" });
  await expect(dialog.locator(".sheet-body")).toContainText(
    "No binders exist yet, so this creates a new binder named Unfiled",
  );
  await expect(dialog).not.toContainText("as newly added");
  await dialog.getByRole("button", { name: "Move cards", exact: true }).click();
  await expectDeckRemoved(page, AYLI);
  const unfiled = (await binders(page)).find((binder) => binder.displayName === "Unfiled");
  expect(unfiled?.totalQuantity).toBe(2);

  // 390: same refusal + choices, last-used binder preselected (our adaptation).
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(([key, value]: [string, string]) => window.localStorage.setItem(key, value), [
    "mtg-tool:last-move-binder",
    unfiled!.collectionId,
  ] as [string, string]);
  await openDelete(page, BRAKK);
  dialog = page.getByRole("dialog", { name: `Delete ${BRAKK}` });
  await expect(dialog.getByText(REFUSAL, { exact: true })).toBeVisible();
  expect(await dialog.evaluate((node) => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
  await expectAxeClean(page);
  await dialog.getByRole("button", { name: "Disassemble", exact: true }).click();
  dialog = page.getByRole("dialog", { name: "Disassemble deck" });
  await expect(dialog).toBeVisible();
  await expectAxeClean(page);
  await dialog.getByRole("button", { name: /^Move cards/ }).click();
  dialog = page.getByRole("dialog", { name: "Move cards" });
  await expect(dialog.getByRole("radio", { name: /Unfiled/ })).toHaveAttribute("aria-checked", "true");
  await expect(dialog).not.toContainText("as newly added");
  // The nested New binder dialog closes on Escape without closing the picker and
  // returns focus to its trigger.
  const newBinder = dialog.getByRole("button", { name: "New binder", exact: true });
  await newBinder.click();
  const createBinder = page.getByRole("dialog", { name: "New binder", exact: true });
  await expect(createBinder).toBeVisible();
  await expect(createBinder.getByLabel("Name", { exact: true })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(createBinder).toHaveCount(0);
  await expect(dialog).toBeVisible();
  await expect(newBinder).toBeFocused();
  await dialog.getByRole("button", { name: "Move cards", exact: true }).click();
  await expectDeckRemoved(page, BRAKK);
  expect((await binders(page)).find((binder) => binder.displayName === "Unfiled")?.totalQuantity).toBe(4);

  // Delete cards is red, explicitly confirmed, and removes current ownership only.
  await openDelete(page, CIRI);
  await page
    .getByRole("dialog", { name: `Delete ${CIRI}` })
    .getByRole("button", { name: "Disassemble", exact: true })
    .click();
  await page
    .getByRole("dialog", { name: "Disassemble deck" })
    .getByRole("button", { name: /^Delete cards/ })
    .click();
  dialog = page.getByRole("dialog", { name: `Delete cards from ${CIRI}` });
  await expect(dialog.getByText(/(2 cards)/u)).toBeVisible();
  await expect(dialog.getByText(/There is no undo/u)).toBeVisible();
  const confirmDelete = dialog.getByRole("button", { name: "Delete cards", exact: true });
  await expect(confirmDelete).toHaveClass(/sheet-danger/u);
  await expectAxeClean(page);
  await confirmDelete.click();
  await expectDeckRemoved(page, CIRI);
  expect((await binders(page)).some((binder) => binder.displayName.includes("Ciri"))).toBe(false);
  expect((await binders(page)).find((binder) => binder.displayName === "Unfiled")?.totalQuantity).toBe(4);

  // Build a new deck moves the copies into a new registered deck.
  await openDelete(page, DINA);
  await page
    .getByRole("dialog", { name: `Delete ${DINA}` })
    .getByRole("button", { name: "Disassemble", exact: true })
    .click();
  await page
    .getByRole("dialog", { name: "Disassemble deck" })
    .getByRole("button", { name: /^Build a new deck/ })
    .click();
  dialog = page.getByRole("dialog", { name: "Build a new deck" });
  await dialog.getByLabel("Name of the new deck").fill("Rebuilt Dina");
  await expectAxeClean(page);
  await dialog.getByRole("button", { name: "Build deck", exact: true }).click();
  await expectDeckRemoved(page, DINA);
  await expect(deckTile(page, "Rebuilt Dina")).toBeVisible();
  const rebuilt = (await registeredDecks(page)).find((deck) => deck.copyCount === 2);
  expect(rebuilt).toBeTruthy();
});
