import { expect, type Page, test } from "@playwright/test";
import {
  closeMaintenance,
  MAINTENANCE_TOOLS,
  type MaintenanceTool,
  maintenanceGear,
  settingsNavItem,
  maintenancePopover,
  openMaintenance,
  openMaintenanceTool,
} from "./maintenance-helpers.js";

type MockStatusOptions = {
  media?: () => string;
  startedAt?: () => string | undefined;
  progress?: () => unknown;
};

async function mockStatuses(page: Page, catalog: () => string, options: MockStatusOptions = {}) {
  await page.route("**/api/catalog/status", (route) => {
    const startedAt = options.startedAt?.();
    const progress = options.progress?.();
    return route.fulfill({
      json: {
        active: null,
        refresh: {
          state: catalog(),
          ...(startedAt ? { startedAt } : {}),
          ...(progress === undefined ? {} : { progress }),
        },
      },
    });
  });
  await page.route("**/api/rules-data/status", (route) =>
    route.fulfill({ json: { supported: true, active: null, refresh: { state: "idle" } } }),
  );
  await page.route("**/api/system/backup/status", (route) =>
    route.fulfill({ json: { backup: { state: "idle" }, destinationReviewSupported: true } }),
  );
  await page.route("**/api/media/status", (route) =>
    route.fulfill({ json: { cache: { configured: true }, hydrate: { state: options.media?.() ?? "idle" } } }),
  );
  await page.route("**/api/collection/status", (route) =>
    route.fulfill({
      json: { sourceNamespace: "primary-collection", activeSnapshotId: "ff810811-fae3-4e9c-97fc-12e6505daf7d" },
    }),
  );
}

const MEASURED_PROGRESS = {
  phase: "downloading",
  phaseStartedAt: "2026-09-12T12:00:00.000Z",
  lastProgressAt: "2026-09-12T12:00:12.000Z",
  counter: { completed: 1, total: 2, unit: "bytes" },
};

function navItems(page: Page) {
  return (Object.keys(MAINTENANCE_TOOLS) as MaintenanceTool[]).map((tool) => settingsNavItem(page, tool));
}

test("Settings starts closed and Escape returns focus to the gear @mobile", async ({ page }) => {
  await mockStatuses(page, () => "idle");
  for (const viewport of [
    { width: 320, height: 844 },
    { width: 390, height: 844 },
    { width: 1280, height: 720 },
  ]) {
    await page.setViewportSize(viewport);
    await page.goto("/#cards");
    const popover = maintenancePopover(page);
    await expect(popover).toBeHidden();
    await expect(page.locator(".data-safety")).toBeHidden();
    await expect(maintenanceGear(page)).toHaveAttribute("aria-expanded", "false");
    await expect(maintenanceGear(page)).toBeVisible();

    await maintenanceGear(page).focus();
    await page.keyboard.press("Enter");
    await expect(popover).toBeVisible();
    await expect(maintenanceGear(page)).toHaveAttribute("aria-expanded", "true");
    await expect(popover.getByRole("button", { name: "Close", exact: true })).toBeFocused();
    expect(await page.evaluate(() => getComputedStyle(document.body).overflow)).toBe("hidden");
    expect(
      await popover.evaluate((element) => ({
        tag: element.tagName,
        role: element.getAttribute("role"),
        ariaModal: element.getAttribute("aria-modal"),
        nativeDialogOpen: document.querySelector("dialog[open]") !== null,
      })),
    ).toEqual({ tag: "DIALOG", role: "dialog", ariaModal: "true", nativeDialogOpen: true });

    const geometry = await popover.evaluate((element) => {
      const box = element.getBoundingClientRect();
      return {
        left: box.left,
        right: box.right,
        top: box.top,
        bottom: box.bottom,
        width: box.width,
        height: box.height,
        viewportWidth: document.documentElement.clientWidth,
        viewportHeight: window.innerHeight,
      };
    });
    expect(geometry.left).toBeGreaterThanOrEqual(0);
    expect(geometry.top).toBeGreaterThanOrEqual(0);
    expect(geometry.right).toBeLessThanOrEqual(geometry.viewportWidth + 1);
    expect(geometry.bottom).toBeLessThanOrEqual(geometry.viewportHeight + 1);
    expect(geometry.width).toBeLessThanOrEqual(geometry.viewportWidth);
    expect(geometry.height).toBeCloseTo(geometry.viewportHeight, 0);

    for (const row of navItems(page)) await expect(row).toBeVisible();
    await expect(popover.getByRole("button", { name: "Back", exact: true })).toHaveCount(0);
    await expect(popover.getByRole("heading", { name: "Appearance", exact: true })).toBeVisible();
    await expect(popover.getByRole("button", { name: "Update now" })).toHaveCount(0);

    await page.keyboard.press("Escape");
    await expect(popover).toBeHidden();
    await expect(maintenanceGear(page)).toBeFocused();
    expect(await page.evaluate(() => getComputedStyle(document.body).overflow)).not.toBe("hidden");
  }
});

test("Settings deep links resolve and close to Home on entry @mobile", async ({ page }) => {
  await page.goto("/#settings/backups");
  const overlay = maintenancePopover(page);
  await expect(overlay.getByRole("button", { name: "Back up now", exact: true })).toBeVisible();
  await closeMaintenance(page);
  await expect(page).toHaveURL(/#home$/);
  await page.goto("/#settings/unknown");
  await expect(settingsNavItem(page, "Appearance")).toHaveAttribute("aria-current", "page");
  await closeMaintenance(page);
});

test("Settings traps Tab focus and keeps the underlying route inert @mobile", async ({ page }) => {
  await page.goto("/#cards");
  const overlay = await openMaintenanceTool(page, "About");
  const close = overlay.getByRole("button", { name: "Close", exact: true });
  const lastControl = overlay
    .locator("details.settings-details")
    .filter({ hasText: "Fan content and licences" })
    .locator("summary");
  await close.focus();
  await page.keyboard.press("Shift+Tab");
  await expect(lastControl).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(close).toBeFocused();
  await maintenanceGear(page).evaluate((gear) => gear.focus());
  await expect(close).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(overlay).toBeHidden();
  await expect(maintenanceGear(page)).toBeFocused();
  await expect(page).toHaveURL(/#cards$/);
});

test("nested backup Escape closes only the child and retains the parent plus path draft", async ({ page }) => {
  await mockStatuses(page, () => "idle");
  await page.goto("/#cards");
  await openMaintenanceTool(page, "Backups");
  const parent = maintenancePopover(page);
  await parent.getByRole("button", { name: "Change folder…", exact: true }).click();
  const child = page.getByRole("dialog", { name: "Use another backup folder", exact: true });
  await expect(child).toBeVisible();
  // The child and Settings keep the background locked.
  expect(await page.evaluate(() => getComputedStyle(document.body).overflow)).toBe("hidden");
  const path = child.getByLabel("Local folder path");
  await expect(path).toBeFocused();
  await path.fill("D:\\Archive Backups\\draft");

  await page.keyboard.press("Escape");
  await expect(child).toBeHidden();
  await expect(parent).toBeVisible();
  await expect(maintenanceGear(page)).toHaveAttribute("aria-expanded", "true");
  // Escape leaves Settings modal after closing the child.
  expect(await page.evaluate(() => getComputedStyle(document.body).overflow)).toBe("hidden");
  await expect(parent.getByRole("button", { name: "Change folder…", exact: true })).toBeFocused();

  await parent.getByRole("button", { name: "Change folder…", exact: true }).click();
  await expect(child).toBeVisible();
  await expect(child.getByLabel("Local folder path")).toHaveValue("D:\\Archive Backups\\draft");
  await page.keyboard.press("Escape");
  await expect(child).toBeHidden();
  await expect(parent).toBeVisible();
  await closeMaintenance(page);
});

test("closed gear reports only published running and failed job states", async ({ page }) => {
  let catalog = "running";
  await mockStatuses(page, () => catalog, {
    startedAt: () => "2026-09-12T12:00:00.000Z",
    progress: () => MEASURED_PROGRESS,
  });
  await page.goto("/#cards");
  await expect(maintenancePopover(page)).toBeHidden();
  const status = page.locator("#maintenance-gear-status");
  await expect(status).toContainText("Running");
  await expect(status).toContainText("A maintenance job is running.");
  await expect(maintenanceGear(page)).toHaveAttribute("aria-describedby", "maintenance-gear-status");

  await openMaintenanceTool(page, "Card updates");
  await expect(maintenancePopover(page).locator(".refresh-progress")).toHaveCount(1);
  const entry = page.locator(".settings-nav button").filter({ has: page.locator("small") });
  // The badge sits below the entry's own text and inside the entry.
  expect(
    await entry.evaluate((button) => {
      const box = (selector: string) => button.querySelector(selector)!.getBoundingClientRect();
      const badge = box("small");
      return badge.top >= box("span").bottom && badge.bottom <= button.getBoundingClientRect().bottom;
    }),
  ).toBe(true);
  await closeMaintenance(page);
  await expect(status).toContainText("Running");

  catalog = "failed";
  const sign = page.locator(".maintenance-gear-status--action");
  await expect(sign).toContainText("Failed", { timeout: 5_000 });
  await expect(status).toContainText("Maintenance needs attention: catalog refresh failed.");
  await expect(maintenanceGear(page)).toHaveAttribute("aria-describedby", "maintenance-gear-status");
});

test("maintenance target selection survives close and navigation without a reload", async ({ page }) => {
  await mockStatuses(page, () => "idle");
  let targetReads = 0;
  await page.route("**/api/collection/named/collections", (route) => {
    targetReads += 1;
    return route.fulfill({ json: { state: "unavailable", reason: "named-collection-metadata-absent" } });
  });
  await page.goto("/#cards");
  const parent = await openMaintenanceTool(page, "Offline pictures");
  const picker = parent.getByRole("combobox", { name: "Which binder?" });
  await expect(picker).toBeDisabled();
  await parent.getByRole("button", { name: "Load binders", exact: true }).click();
  await expect(picker).toBeEnabled();
  await picker.selectOption("legacy-main");
  await expect(parent.getByText("Selected: Main collection", { exact: false })).toBeVisible();

  await closeMaintenance(page);
  await page.getByRole("link", { name: "Decks", exact: true }).click();
  const reopened = await openMaintenanceTool(page, "Offline pictures");
  await expect(page.locator("#settings-overlay")).toHaveCount(1);
  await expect(reopened.getByRole("combobox", { name: "Which binder?" })).toHaveValue("legacy-main");
  await expect(reopened.getByText("Selected: Main collection", { exact: false })).toBeVisible();
  expect(targetReads).toBe(1);
  await closeMaintenance(page);
});

test("navigation retains a running job while the popover stays closed and issues no duplicate action", async ({
  page,
}) => {
  const starts: string[] = [];
  const statusReads: number[] = [];
  await mockStatuses(page, () => "running", {
    startedAt: () => "2026-09-12T12:00:00.000Z",
    progress: () => MEASURED_PROGRESS,
  });
  page.on("request", (request) => {
    if (request.method() === "POST" && request.url().includes("/api/catalog/refresh")) starts.push(request.url());
    if (request.method() === "GET" && request.url().includes("/api/catalog/status")) statusReads.push(Date.now());
  });
  await page.goto("/#cards");
  await expect(page.locator("#maintenance-gear-status")).toContainText("Running");
  for (const view of ["Collections", "Decks", "Cards"] as const) {
    await page.getByRole("link", { name: view, exact: true }).click();
    await expect(maintenancePopover(page)).toBeHidden();
    await expect(page.locator("#maintenance-gear-status")).toContainText("Running");
  }
  await openMaintenanceTool(page, "Card updates");
  await expect(maintenancePopover(page).getByRole("button", { name: "Cancel update", exact: true })).toBeVisible();
  await expect(maintenancePopover(page).locator(".refresh-progress")).toHaveCount(1);
  const readsBefore = statusReads.length;
  await page.waitForTimeout(1_200);
  const readsWhileOpen = statusReads.length - readsBefore;
  expect(readsWhileOpen, "one controller polls at most about once per second").toBeLessThanOrEqual(2);
  expect(starts).toEqual([]);
  await closeMaintenance(page);
});

// A guarded request can fail before the service publishes any job state. That is
// request attention, not a failed job; the exact message must still be available
// when the retained popover is reopened.
test("a failed request with no published job shows Attention and keeps its message", async ({ page }) => {
  await mockStatuses(page, () => "idle");
  await page.route("**/api/catalog/refresh", (route) =>
    route.fulfill({ status: 500, json: { error: "Card data could not be updated." } }),
  );
  await page.goto("/#cards");
  await openMaintenanceTool(page, "Card updates");
  const message = maintenancePopover(page).locator(".maintenance-message[role=status]");
  await maintenancePopover(page).getByRole("button", { name: "Update now" }).click();
  await expect(message).toHaveText("Card data could not be updated.");
  await closeMaintenance(page);

  const status = page.locator("#maintenance-gear-status");
  const sign = page.locator(".maintenance-gear-status--action");
  await expect(sign).toContainText("Attention");
  await expect(sign).toHaveAccessibleName("Attention: open Card updates");
  await expect(status).toContainText("Maintenance needs attention: Card data could not be updated.");
  await expect(sign).not.toContainText("Failed");
  await expect(status).not.toContainText("catalog refresh failed");

  await openMaintenanceTool(page, "Card updates");
  await expect(message).toHaveText("Card data could not be updated.");
  await closeMaintenance(page);
});

test("a request failure while another job runs shows both Running and Attention", async ({ page }) => {
  await mockStatuses(page, () => "idle", { media: () => "running" });
  await page.route("**/api/rules-data/refresh", (route) =>
    route.fulfill({ status: 500, json: { error: "Rules data could not be refreshed." } }),
  );
  await page.goto("/#cards");
  const status = page.locator("#maintenance-gear-status");
  await expect(status).toContainText("Running");
  const settings = await openMaintenanceTool(page, "Commander rules");
  await settings.getByText("Troubleshooting", { exact: true }).click();
  await settings.getByRole("button", { name: "Refresh rules data", exact: true }).click();
  await expect(maintenancePopover(page).locator(".maintenance-message[role=status]")).toHaveText(
    "Rules data could not be refreshed.",
  );
  await closeMaintenance(page);
  const sign = page.locator(".maintenance-gear-status--action");
  await expect(sign).toContainText("Running · Attention");
  await expect(sign).toHaveAccessibleName("Running · Attention: open Commander rules");
  await expect(status).toContainText("Maintenance needs attention: Rules data could not be refreshed.");
  await expect(sign).not.toContainText("Failed");
});

test("a failed card data sign opens the Card data page", async ({ page }) => {
  await mockStatuses(page, () => "failed");
  await page.goto("/#cards");
  const sign = page.getByRole("button", { name: "Failed: open Card updates", exact: true });
  await expect(sign).toContainText("Failed");
  await sign.click();
  const popover = maintenancePopover(page);
  await expect(popover).toBeVisible();
  await expect(settingsNavItem(page, "Card updates")).toHaveAttribute("aria-current", "page");
  await expect(popover.getByRole("heading", { name: "Card updates", level: 3 })).toBeVisible();
  await expect(page).toHaveURL(/#settings\/card-data$/);
});

test("a start success notice is not misclassified as an error", async ({ page }) => {
  let catalog = "idle";
  let starts = 0;
  await mockStatuses(page, () => catalog);
  await page.route("**/api/catalog/refresh", (route) => {
    starts += 1;
    catalog = "running";
    return route.fulfill({ json: { active: null, refresh: { state: "running" } } });
  });
  await page.goto("/#cards");
  await openMaintenanceTool(page, "Card updates");
  await maintenancePopover(page).getByRole("button", { name: "Update now" }).click();
  await expect(maintenancePopover(page).locator(".maintenance-message[role=status]")).toContainText(
    "Updating card data. You can keep using the app while it runs.",
  );
  await closeMaintenance(page);

  const status = page.locator("#maintenance-gear-status");
  await expect(status).toContainText("Running");
  await expect(status).not.toContainText("Attention");
  await expect(status).not.toContainText("Failed");
  expect(starts).toBe(1);
});

test("section navigation keeps one dialog and replaces the Settings history entry", async ({ page }) => {
  await mockStatuses(page, () => "idle");
  await page.goto("/#cards");
  const overlay = await openMaintenanceTool(page, "Backups");
  await expect(settingsNavItem(page, "Backups")).toBeFocused();
  await expect(page).toHaveURL(/#settings\/backups$/);
  await openMaintenanceTool(page, "Commander rules");
  await expect(overlay.locator("#commander-profile-setup")).toBeHidden();
  await overlay.getByText("Troubleshooting", { exact: true }).click();
  await expect(overlay.locator("#commander-profile-setup")).toBeVisible();
  await expect(overlay).toHaveCount(1);
  await closeMaintenance(page);
  await expect(page).toHaveURL(/#cards$/);
  await expect(maintenanceGear(page)).toBeFocused();
  await openMaintenance(page);
  await expect(settingsNavItem(page, "Appearance")).toHaveAttribute("aria-current", "page");
});

test("image caching stays indeterminate until measured progress arrives", async ({ page }) => {
  await mockStatuses(page, () => "idle", { media: () => "running" });
  await page.goto("/#cards");
  const popover = await openMaintenanceTool(page, "Offline pictures");
  await expect(popover.getByText("Starting…", { exact: true })).toBeVisible();
  const progress = popover.getByRole("progressbar", { name: "Saving card pictures" });
  await expect(progress).not.toHaveAttribute("value");
  await expect(popover).not.toContainText("0 of 0 pictures done");
});

test("Settings Close target matches the visible button at every edge (maintenance gear) @mobile", async ({ page }) => {
  await mockStatuses(page, () => "idle");
  for (const viewport of [
    { width: 1280, height: 720 },
    { width: 390, height: 844 },
  ]) {
    await page.setViewportSize(viewport);
    await page.goto("/#cards");
    // Failure case: scroll the page before Settings opens. The dialog is fixed,
    // so the visible button and its hit box must still line up on the first click.
    // The Cards tab without results is shorter than the window, so make it scroll.
    await page.evaluate(() => {
      document.body.style.minHeight = "2000px";
      window.scrollTo(0, 800);
    });
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
    await openMaintenance(page);
    const close = maintenancePopover(page).getByRole("button", { name: "Close", exact: true });
    const box = (await close.boundingBox())!;
    expect(box.height, "Close keeps a real 36-44 px target").toBeGreaterThanOrEqual(36);
    expect(box.height).toBeLessThanOrEqual(44);
    expect(box.width).toBeGreaterThanOrEqual(36);
    // The packaged app marks the sticky top bar as a window-drag band, and the
    // dialog header overlaps it. The Close target must opt out, or Electron
    // turns the click into a window drag even though the browser paints the
    // dialog on top.
    const appRegion = await close.evaluate((element) =>
      getComputedStyle(element).getPropertyValue("-webkit-app-region"),
    );
    if (appRegion !== "") expect(appRegion, "Close opts out of the window-drag band").toBe("no-drag");
    const points = {
      centre: { x: box.x + box.width / 2, y: box.y + box.height / 2 },
      left: { x: box.x + 2, y: box.y + box.height / 2 },
      right: { x: box.x + box.width - 2, y: box.y + box.height / 2 },
      top: { x: box.x + box.width / 2, y: box.y + 2 },
      bottom: { x: box.x + box.width / 2, y: box.y + box.height - 2 },
    };
    for (const [name, point] of Object.entries(points)) {
      const hit = await page.evaluate(
        ({ x, y }) =>
          document.elementFromPoint(x, y) === document.querySelector("#settings-overlay .settings-header button"),
        point,
      );
      expect(hit, `elementFromPoint at the ${name} of Close returns the button`).toBe(true);
    }
    for (const [name, point] of Object.entries(points)) {
      if (!(await maintenancePopover(page).isVisible())) await openMaintenance(page);
      await page.mouse.click(point.x, point.y);
      await expect(maintenancePopover(page), `clicking the ${name} of Close closes Settings`).toBeHidden();
      await expect(maintenanceGear(page)).toHaveAttribute("aria-expanded", "false");
    }
    await openMaintenance(page);
    await expect(close).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(close).not.toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await expect(close).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(maintenancePopover(page)).toBeHidden();
  }
});

test("chooses a start screen, opens a bare address on it and restores defaults", async ({ page }) => {
  await mockStatuses(page, () => "idle");
  await page.goto("/");
  await openMaintenanceTool(page, "Appearance");
  const overlay = maintenancePopover(page);
  const start = overlay.getByRole("radiogroup", { name: "Open the app on", exact: true });
  await start.getByRole("radio", { name: "Decks", exact: true }).check();
  expect(await page.evaluate(() => window.localStorage.getItem("mtg-tool.start-screen.v1"))).toBe("decks");

  await page.goto("/");
  await expect(page).toHaveURL(/#decks$/);
  await expect(page.getByRole("tab", { name: "My decks", exact: true })).toBeVisible();

  await openMaintenanceTool(page, "Appearance");
  const restore = overlay.getByRole("button", { name: "Restore defaults", exact: true });
  await expect(restore).not.toHaveAttribute("aria-disabled", "true");
  await restore.click();
  await expect(start.getByRole("radio", { name: "Home", exact: true })).toBeChecked();
  const status = overlay.locator('[role="status"]', { hasText: "Defaults restored." });
  await expect(status).toHaveCount(1);
  await expect(restore).toHaveAttribute("aria-disabled", "true");
  await expect(restore).toBeFocused();
  expect(await page.evaluate(() => window.localStorage.getItem("mtg-tool.start-screen.v1"))).toBe("home");
});
