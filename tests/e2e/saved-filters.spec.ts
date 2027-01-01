import { expect, test } from "@playwright/test";

test("saves a common filter on Cards and applies it in a binder", async ({ page }) => {
  await page.goto("/#cards");
  await expect(page.getByRole("heading", { name: "Browse every card", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Filters", exact: true }).click();
  let dialog = page.getByRole("dialog", { name: "Filters" });
  await dialog
    .getByRole("group", { name: "Rarity", exact: true })
    .getByRole("button", { name: "Rare", exact: true })
    .click();
  await dialog.getByRole("button", { name: "Saved filters", exact: true }).click();
  await dialog.getByLabel("Save this combination", { exact: true }).fill("Shared rare");
  await dialog.getByRole("button", { name: "Save filter combination", exact: true }).click();
  await expect(dialog.getByText("Saved “Shared rare” on this computer.", { exact: true })).toBeVisible();
  await page.keyboard.press("Escape");

  await page.goto("/#collection/main");
  await expect(page.getByRole("button", { name: "Filters", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Filters", exact: true }).click();
  dialog = page.getByRole("dialog", { name: "Filter this binder" });
  await dialog.getByRole("button", { name: "Saved filters", exact: true }).click();
  await dialog.getByLabel("Use a saved combination", { exact: true }).selectOption({ label: "Shared rare" });
  await dialog.getByRole("button", { name: "Apply saved filter combination", exact: true }).click();
  await expect(dialog.getByText("Applied “Shared rare”.", { exact: true })).toBeVisible();
  await expect(
    dialog.getByRole("group", { name: "Rarity", exact: true }).getByRole("button", { name: "Rare", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
});
