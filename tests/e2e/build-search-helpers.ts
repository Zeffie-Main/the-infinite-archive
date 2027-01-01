import { expect, type Page } from "@playwright/test";

export function searchOptionsToggle(page: Page) {
  return page.getByRole("button", { name: "Search options", exact: true });
}

export function searchOptionsPanel(page: Page) {
  return page.locator(".build-search-options-panel");
}

/** Opens the Build search options disclosure and waits for its panel. */
export async function openSearchOptions(page: Page) {
  const toggle = searchOptionsToggle(page);
  if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(searchOptionsPanel(page)).toBeVisible();
}

/** Closes the Build search options disclosure if it is open. */
export async function closeSearchOptions(page: Page) {
  const toggle = searchOptionsToggle(page);
  if ((await toggle.getAttribute("aria-expanded")) === "true") await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(searchOptionsPanel(page)).toBeHidden();
}
