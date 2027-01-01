import { expect, type Locator, type Page, test } from "@playwright/test";

export const COLLECTION_IMPORT_REGION_ID = "collection-import-region";
export const COLLECTION_OPTIONS_MENU_ID = "collection-options-menu";

/**
 * Reset the isolated fixture's legacy Main collection before a test that asserts
 * its exact imported contents. Imports add now, so the shared default-lane store
 * would otherwise carry cards from earlier specs into these assertions.
 */
export async function resetMainCollection(page: Page): Promise<void> {
  const health = await (await page.request.get("/api/health")).json();
  const baseURL = test.info().project.use.baseURL ?? "http://127.0.0.1:4312";
  const response = await page.request.post("/test-control/reset-main-collection", {
    headers: {
      Origin: new URL(baseURL).origin,
      "content-type": "application/json",
      "x-mtg-tool-write-token": health.writeToken,
    },
    data: {},
  });
  expect(response.ok(), await response.text()).toBeTruthy();
}

/**
 * The compact overview action that owns Import, Export and Settings. It is the
 * retained focus target after import and the anchor for the floating popover.
 */
export function collectionOptionsTrigger(page: Page) {
  return page.getByRole("button", { name: "Collection options", exact: true });
}

export function collectionOptionsMenu(page: Page) {
  return page.locator(`#${COLLECTION_OPTIONS_MENU_ID}`);
}

/**
 * Compatibility name used by the existing collection flows. It now points at
 * the options anchor rather than a standalone visible Import button.
 */
export function importCsvTrigger(page: Page) {
  return collectionOptionsTrigger(page);
}

export async function openCollectionOptions(page: Page) {
  const trigger = collectionOptionsTrigger(page);
  await expect(trigger).toBeVisible();
  await expect(trigger).toBeEnabled();
  if ((await trigger.getAttribute("aria-expanded")) !== "true") {
    await trigger.click();
  }
  const menu = collectionOptionsMenu(page);
  await expect(menu).toBeVisible();
  return menu;
}

export function collectionOptionsAction(page: Page, name: string) {
  return collectionOptionsMenu(page).getByRole("button", { name, exact: true });
}

export function collectionImportRegion(page: Page) {
  return page.locator(`#${COLLECTION_IMPORT_REGION_ID}`);
}

export function collectionImportPanel(page: Page) {
  // The Import overlay is a modal sheet dialog; it exists only while open.
  return page.locator("dialog.collection-import-sheet");
}

export function collectionContinueButton(page: Page) {
  return collectionImportPanel(page).getByRole("button", { name: "Review import", exact: true });
}

export function collectionImportButton(page: Page) {
  // Only the legacy Main fallback has an Import submit; choosing a binder tile
  // starts the import at once, and a new binder imports from its Create dialog.
  return collectionImportPanel(page).getByRole("button", { name: /^Import$/ });
}

/** The stacked New binder dialog, shared with Collections +. */
export function collectionNewBinderDialog(page: Page) {
  return page.getByRole("dialog", { name: "New binder", exact: true });
}

export function collectionCreateBinderButton(page: Page) {
  return collectionNewBinderDialog(page).getByRole("button", { name: "Create", exact: true });
}

/** Destination-stage Back control. It is distinct from the stage Cancel. */
export function collectionBackButton(page: Page) {
  return collectionImportPanel(page).getByRole("button", { name: "Back", exact: true });
}

/** Destination-stage Cancel, scoped to the stage actions. */
export function collectionStageCancel(page: Page) {
  return collectionImportPanel(page)
    .locator(".collection-import-actions-buttons")
    .getByRole("button", { name: "Cancel", exact: true });
}

export function collectionCsvInput(page: Page) {
  return collectionImportPanel(page).getByLabel("Import CSV", { exact: true });
}

export function collectionTextInput(page: Page) {
  return collectionImportPanel(page).getByLabel("Import text", { exact: true });
}

export function collectionCsvFileInput(page: Page) {
  return collectionImportPanel(page).getByLabel("From file", { exact: true });
}

export function collectionNewNameInput(page: Page) {
  return collectionNewBinderDialog(page).getByLabel("Name", { exact: true });
}

/**
 * Opens the stacked New binder dialog through the shared picker's New binder
 * control. The Name field must mount focused; the chooser never opens it implicitly.
 */
export async function chooseNewCollectionDestination(page: Page) {
  chosenTile.delete(page);
  const panel = collectionImportPanel(page);
  const trigger = collectionNewCollectionTrigger(page);
  await expect(panel.getByRole("heading", { name: "Choose a binder", exact: true })).toBeVisible();
  await expect(trigger).toBeVisible();
  await expect(trigger).toBeEnabled();
  await trigger.click();
  await expect(trigger).toHaveAttribute("aria-expanded", "true");
  const dialog = collectionNewBinderDialog(page);
  await expect(dialog).toBeVisible();
  const input = collectionNewNameInput(page);
  await expect(input).toBeVisible();
  await expect(input).toBeFocused();
  return input;
}

export function collectionDestinationSearch(page: Page) {
  return collectionImportPanel(page).getByRole("searchbox", {
    name: "Search binders",
    exact: true,
  });
}

/** The explicit control that opens the new-binder name field. */
export function collectionNewCollectionTrigger(page: Page) {
  return collectionImportPanel(page).getByRole("button", { name: "New binder", exact: true });
}

/** Compact binder chooser card, identified by its authored UUID. */
export function collectionDestinationCard(page: Page, collectionId: string) {
  return collectionImportPanel(page).locator(`.binder-picker-card[data-collection-id="${collectionId}"]`);
}

export function collectionInputHeading(page: Page) {
  return collectionImportPanel(page).getByRole("heading", { name: "Import", exact: true });
}

export function collectionDestinationHeading(page: Page) {
  return collectionImportPanel(page).getByRole("heading", {
    name: /^(Choose a binder|Confirm the Main collection)$/,
  });
}

/**
 * Reveals the overview import panel through the compact options popover.
 * Missing or miswired controls fail the test; there is no fallback to a hidden
 * panel, so a regression cannot look like a successful import setup.
 */
export async function revealCollectionImport(page: Page) {
  const trigger = collectionOptionsTrigger(page);
  await expect(trigger).toBeVisible();
  await expect(trigger).toHaveAccessibleName("Collection options");
  if (await collectionImportPanel(page).isVisible()) return collectionImportPanel(page);
  await expect(trigger).toBeEnabled();
  const menu = await openCollectionOptions(page);
  const action = menu.getByRole("button", { name: "Import", exact: true });
  await expect(action).toBeVisible();
  await expect(action).toBeEnabled();
  await action.click();
  await expect(menu).toBeHidden();
  const panel = collectionImportPanel(page);
  await expect(panel).toBeVisible();
  return panel;
}

/**
 * Returns the panel to the staged input without hiding it. Changing a file or
 * text draft on the destination stage would otherwise wait forever for a
 * control that is not mounted.
 */
export async function ensureCollectionInputStage(page: Page) {
  await revealCollectionImport(page);
  const inputHeading = collectionInputHeading(page);
  if (!(await inputHeading.isVisible())) {
    await expect(collectionDestinationHeading(page)).toBeVisible();
    const back = collectionBackButton(page);
    await expect(back).toBeEnabled();
    await back.click();
    // Back restores focus to the staged input on the next animation frame. Wait
    // for that pending restore so a caller that focuses another control
    // immediately cannot lose it to a late frame.
    await expect(collectionImportPanel(page).locator("textarea")).toBeFocused();
  }
  await expect(inputHeading).toBeVisible();
  await expect(collectionContinueButton(page)).toHaveCount(1);
  return collectionImportPanel(page);
}

/**
 * Advances from the staged input to the explicit destination stage. The button
 * must be mounted, enabled and replace the input stage, so a guard that
 * silently refuses Continue cannot be mistaken for a completed transition.
 */
export async function continueCollectionImport(page: Page) {
  const panel = collectionImportPanel(page);
  const continueButton = collectionContinueButton(page);
  await expect(continueButton).toHaveCount(1);
  await expect(continueButton).toBeEnabled();
  await continueButton.click();
  const destinationHeading = collectionDestinationHeading(page);
  await expect(destinationHeading).toBeVisible();
  // The named chooser puts focus in its search box; the legacy fallback has none.
  if ((await destinationHeading.textContent())?.trim() === "Choose a binder") {
    await expect(collectionDestinationSearch(page)).toBeFocused();
  }
  await expect(continueButton).toHaveCount(0);
  return panel;
}

/** Stages a real local CSV file through the file-only read, then continues. */
export async function stageCollectionFile(page: Page, name: string, contents: string, mimeType = "text/csv") {
  const panel = await ensureCollectionInputStage(page);
  // Import opens on plain Text; a CSV file is explicitly a CSV draft.
  await panel.getByRole("radio", { name: "CSV file", exact: true }).check();
  await collectionCsvFileInput(page).setInputFiles({ name, mimeType, buffer: Buffer.from(contents) });
  await expect(panel.locator(".collection-import-source-summary").filter({ hasText: name })).toBeVisible();
  return continueCollectionImport(page);
}

/** Stages plain text through its mode control, then continues. */
export async function stageCollectionText(page: Page, text: string) {
  await ensureCollectionInputStage(page);
  const panel = collectionImportPanel(page);
  await panel.getByRole("radio", { name: "Text", exact: true }).check();
  await collectionTextInput(page).fill(text);
  await expect(collectionContinueButton(page)).toBeEnabled();
  return continueCollectionImport(page);
}

// A tile click is the whole confirmation, so choosing only locates the tile; the
// spec starts the import (and can arm its response wait first) with startCollectionImport.
const chosenTile = new WeakMap<Page, Locator>();

/** Starts the import through the chosen tile, the stacked Create dialog, or legacy Import. */
export async function startCollectionImport(page: Page) {
  const tile = chosenTile.get(page);
  chosenTile.delete(page);
  if (tile) {
    await tile.click();
    return;
  }
  const create = collectionCreateBinderButton(page);
  if (await create.count()) {
    await create.click();
    return;
  }
  await collectionImportButton(page).click();
}

/** A destination tile's accessible label is its name, with its card count when known. */
function destinationTileLabel(displayName: string) {
  return new RegExp(`^${displayName.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}(?:, \\d[\\d,]* cards?)?$`, "u");
}

/**
 * Locates an existing imported destination by its authored UUID and verifies
 * that the shared binder card carries the expected display name and card count
 * before the click starts the import. Importing adds to the binder, so there is
 * no replace warning to wait for.
 */
export async function chooseImportedDestination(page: Page, collectionId: string, displayName: string) {
  const panel = collectionImportPanel(page);
  await expect(collectionDestinationHeading(page)).toBeVisible();
  const search = collectionDestinationSearch(page);
  await expect(search).toBeVisible();
  await expect(search).toBeEnabled();
  await search.fill(displayName);
  const card = collectionDestinationCard(page, collectionId);
  await expect(card).toHaveCount(1);
  await expect(card).toBeVisible();
  await expect(card).toHaveAttribute("aria-label", destinationTileLabel(displayName));
  await expect(panel.locator(".collection-import-replace-note")).toHaveCount(0);
  chosenTile.set(page, card);
  return card;
}

/** Reads the rendered card labels from the actual chooser, not a hidden control. */
export async function importedDestinationLabels(page: Page) {
  const cards = collectionImportPanel(page).locator(".binder-picker-card");
  await expect(collectionDestinationHeading(page)).toBeVisible();
  await expect(cards.first()).toBeAttached();
  return cards.evaluateAll((elements) =>
    elements.map((element) => element.getAttribute("aria-label") ?? element.textContent ?? ""),
  );
}

/**
 * Asserts the real post-apply UX. Only call after a parsed, committed response:
 * the panel collapses, focus returns to the disclosure toggle, and the binder
 * now appears on the overview. The binder is the success signal; a zero-warning
 * import renders no result banner.
 */
export async function expectCollectionImportSucceeded(page: Page, outcome: string | RegExp) {
  const anchor = collectionOptionsTrigger(page);
  await expect(collectionImportPanel(page)).toBeHidden();
  await expect(collectionImportRegion(page)).toBeHidden();
  await expect(collectionOptionsMenu(page)).toHaveCount(0);
  await expect(anchor).toHaveAttribute("aria-expanded", "false");
  await expect(anchor).toBeEnabled();
  await expect(anchor).toBeFocused();
  // The binder appearing is the success signal for every outcome shape.
  await expect(page.locator(".collection-overview-list a.collection-overview-entry--link").first()).toBeVisible();
  await expect(page.getByRole("status").filter({ hasText: "Import finished" })).toHaveText("Import finished");
  if (typeof outcome === "string") {
    const binderName = outcome.match(/\bin (.+)\.$/u)?.[1];
    if (binderName && binderName !== "the Main collection")
      await expect(page.getByRole("link", { name: binderName, exact: true })).toBeVisible();
  }
  const resultStatus = page.locator(".collection-import-result [role='status']");
  if ((await resultStatus.count()) > 0) await expect(resultStatus).not.toContainText("Imported ");
}

/**
 * Asserts a failed, blocked or ambiguous apply left the staged panel visible.
 * Because the overview only renders an apply outcome when collapsed, an open
 * import panel also proves no success status is being read from hidden chrome.
 */
export async function expectCollectionImportStillOpen(page: Page) {
  const anchor = collectionOptionsTrigger(page);
  await expect(anchor).toBeVisible();
  await expect(anchor).toBeEnabled();
  await expect(collectionImportPanel(page)).toBeVisible();
  return collectionImportPanel(page);
}

/** Escape ends the flow (discarding the draft) and returns focus to the anchor. */
export async function hideCollectionImport(page: Page) {
  const anchor = collectionOptionsTrigger(page);
  await page.keyboard.press("Escape");
  // Escape in a search field first clears it; a second press closes the overlay.
  if ((await collectionImportPanel(page).count()) > 0) await page.keyboard.press("Escape");
  await expect(collectionOptionsMenu(page)).toHaveCount(0);
  await expect(anchor).toHaveAttribute("aria-expanded", "false");
  await expect(collectionImportRegion(page)).toBeHidden();
  await expect(collectionImportPanel(page)).toHaveCount(0);
  await expect(anchor).toBeFocused();
  return anchor;
}
