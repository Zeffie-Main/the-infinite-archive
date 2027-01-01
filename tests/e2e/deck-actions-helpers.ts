import { expect, type Locator, type Page } from "@playwright/test";

export type DeckActionName = "Edit" | "Import" | "Duplicate" | "Export" | "Delete";

/** Opens the deck-detail actions menu and returns the requested menu item. */
export async function openDeckAction(page: Page, name: DeckActionName): Promise<Locator> {
  const trigger = page.getByRole("button", { name: "Deck actions", exact: true });
  if ((await trigger.getAttribute("aria-expanded")) !== "true") await trigger.click();
  return page.getByRole("menuitem", { name, exact: true });
}

/** Enters Build mode and keeps existing editable-row tests on the Columns view. */
export async function openEditableList(page: Page, { autoSave = true } = {}) {
  const build = page.getByRole("button", { name: "Build mode", exact: true });
  if ((await build.getAttribute("aria-pressed")) !== "true") await build.click();
  await page.getByRole("combobox", { name: "View", exact: true }).selectOption("columns");
  if (!autoSave) return;
  // shortcut: these row specs predate manual Save and test row behavior, not saving, so a timer presses Save
  // for them like the old autosave did; build-mode-manual-save.spec.ts covers the manual flow. Drop it per spec as they adopt saveBuildDraft.
  await page.evaluate(() => {
    const flag = window as unknown as { __e2eAutoSave?: number };
    if (flag.__e2eAutoSave) return;
    flag.__e2eAutoSave = window.setInterval(() => {
      if (document.querySelector('[data-save-state="unsaved"]'))
        document.querySelector<HTMLButtonElement>('.build-save[aria-disabled="false"]')?.click();
    }, 50);
  });
}

/** Leaves Build mode and shows the full-width List rows, the layout that flushes counts. */
export async function openDeckRows(page: Page) {
  const build = page.getByRole("button", { name: "Build mode", exact: true });
  if ((await build.getAttribute("aria-pressed")) === "true") await build.click();
  const list = page.getByRole("button", { name: "List", exact: true });
  if ((await list.getAttribute("aria-pressed")) !== "true") await list.click();
}

const buildSave = (page: Page) =>
  page.getByRole("toolbar", { name: "Build controls" }).getByRole("button", { name: "Save", exact: true });

/** Build mode keeps edits as a draft; Save writes them as one revision. Use this for a save that succeeds. */
export async function saveBuildDraft(page: Page) {
  await buildSave(page).click();
  await expect(buildSave(page)).toBeDisabled();
}

/** Clicks Save without waiting for it to finish, for saves that are expected to fail. */
export async function clickBuildSave(page: Page) {
  await buildSave(page).click();
}

export async function activateQuantity(button: Locator) {
  await button.focus();
  await button.press("Enter");
}

/** Like saveBuildDraft for specs that also run openEditableList's Save timer, which may already have saved. */
export async function settleBuildDraft(page: Page) {
  // The timer can win the race after the check, which leaves the button disabled and the click waiting.
  if ((await buildSave(page).getAttribute("aria-disabled")) === "false")
    await buildSave(page)
      .click({ timeout: 2000 })
      .catch(() => undefined);
  await expect(buildSave(page)).toBeDisabled();
}
