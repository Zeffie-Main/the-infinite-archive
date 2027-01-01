import { expect, type Page } from "@playwright/test";

export const MAINTENANCE_TOOLS = {
  Appearance: "display",
  "Cards and decks": "cards-and-decks",
  "Card updates": "card-data",
  Backups: "backups",
  "Offline pictures": "collection-images",
  "Disk space": "storage",
  "Commander rules": "rules",
  About: "about",
} as const;

export type MaintenanceTool = keyof typeof MAINTENANCE_TOOLS;

export function maintenanceGear(page: Page) {
  return page.getByRole("button", { name: "Settings", exact: true });
}

/** The retained Settings dialog. */
export function maintenancePopover(page: Page) {
  return page.locator("#settings-overlay");
}

export function settingsNavItem(page: Page, tool: MaintenanceTool) {
  return maintenancePopover(page)
    .getByRole("navigation", { name: "Settings sections" })
    .getByRole("button", { name: new RegExp(`^${tool}\\b`, "u") });
}

export function maintenanceSection(page: Page) {
  return maintenancePopover(page).locator(".data-safety");
}

/** Opens the gear without assuming which view (if any) was retained. */
export async function openMaintenance(page: Page) {
  const gear = maintenanceGear(page);
  if ((await gear.getAttribute("aria-expanded")) !== "true") {
    await expect(gear).toHaveAttribute("aria-expanded", "false");
    await gear.click();
  }
  const popover = maintenancePopover(page);
  await expect(popover).toBeVisible();
  await expect(gear).toHaveAttribute("aria-expanded", "true");
  return popover;
}

export async function openMaintenanceTool(page: Page, tool: MaintenanceTool) {
  const overlay = await openMaintenance(page);
  const item = settingsNavItem(page, tool);
  if ((await item.getAttribute("aria-current")) !== "page") await item.click();
  await expect(item).toHaveAttribute("aria-current", "page");
  return overlay;
}

export async function closeMaintenance(page: Page) {
  const popover = maintenancePopover(page);
  if (await popover.isVisible()) {
    await popover.getByRole("button", { name: "Close", exact: true }).click();
    await expect(popover).toBeHidden();
  }
  await expect(maintenanceGear(page)).toHaveAttribute("aria-expanded", "false");
}
