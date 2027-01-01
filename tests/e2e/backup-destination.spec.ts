import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, type Route, test } from "@playwright/test";
import { openMaintenanceTool } from "./maintenance-helpers.js";

const reviewId = "2b64c12a-8644-42b1-9644-ebce0485db34";
const capacity = {
  availableBytes: "536870912",
  requiredAdditionalBytes: "268443648",
  sourceBytes: 1024,
  estimate: "8x-input-plus-256MiB-not-a-reservation",
  sufficient: true,
};
const reviewed = (directory: string) => ({
  reviewId,
  directory,
  capacity,
  expiresAt: new Date(Date.now() + 300_000).toISOString(),
});

async function openFolderDialog(page: Page) {
  // Exercise the capability-aware fallback: this installation cannot remember a
  // folder, so the one-time label and review-only request body are expected.
  await page.route("**/api/system/backup/destination/capability", (route) =>
    route.fulfill({ json: { persistenceSupported: false } }),
  );
  await page.goto("/");
  const maintenance = await openMaintenanceTool(page, "Backups");
  await expect(maintenance.locator(".settings-breadcrumb")).toHaveCount(0);
  await expect(maintenance.getByRole("heading", { name: "Backups", level: 3 })).toBeVisible();
  await maintenance.getByRole("button", { name: "Change folder…", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Use another backup folder", exact: true });
  await expect(dialog.getByLabel("Local folder path")).toBeFocused();
  return dialog;
}

test("backup folder UI reviews space, applies one nonce and retains existing modal layout @mobile", async ({
  page,
}, info) => {
  let backup: Record<string, unknown> = { state: "idle" };
  await page.route("**/api/system/backup/status", (route) =>
    route.fulfill({ json: { backup, destinationReviewSupported: true } }),
  );
  let sufficient = false;
  await page.route("**/api/system/backup/destination/review", async (route) => {
    const { directory } = route.request().postDataJSON();
    await route.fulfill({
      json: {
        ...reviewed(directory),
        capacity: sufficient ? capacity : { ...capacity, availableBytes: "1", sufficient: false },
      },
    });
  });
  let finish!: () => void;
  const acknowledge = new Promise<void>((done) => {
    finish = done;
  });
  const starts: unknown[] = [];
  await page.route("**/api/system/backup", async (route) => {
    starts.push(route.request().postDataJSON());
    await acknowledge;
    backup = { state: "succeeded", fileName: "authored.bundle", destinationDirectory: "D:\\Archive Backups" };
    await route.fulfill({
      status: 202,
      json: { backup: { ...backup, state: "running" }, destinationReviewSupported: true },
    });
  });
  try {
    await page.setViewportSize({ width: info.project.name.includes("mobile") ? 320 : 1280, height: 844 });
    const dialog = await openFolderDialog(page);
    const input = dialog.getByLabel("Local folder path");
    await input.fill("D:\\Archive Backups\\" + "long-folder-".repeat(12));
    await dialog.getByRole("button", { name: "Review folder", exact: true }).click();
    await expect(
      dialog.getByText("This folder does not currently have enough free space.", { exact: false }),
    ).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Create one-time backup here", exact: true })).toBeDisabled();
    expect(await dialog.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    const accessibility = await new AxeBuilder({ page }).include(".backup-destination-dialog").analyze();
    expect(accessibility.violations).toEqual([]);
    sufficient = true;
    await input.fill("D:\\Archive Backups");
    await expect(dialog.getByRole("region", { name: "Reviewed backup folder" })).toHaveCount(0);
    await dialog.getByRole("button", { name: "Review folder", exact: true }).click();
    await expect(dialog.getByRole("region", { name: "Reviewed backup folder" })).toBeVisible();
    await dialog.getByRole("button", { name: "Create one-time backup here", exact: true }).click();
    await expect(dialog.getByRole("button", { name: "Starting backup…", exact: true })).toBeDisabled();
    await expect(dialog.getByRole("button", { name: "Cancel", exact: true })).toBeDisabled();
    expect(starts).toEqual([{ destinationReviewId: reviewId }]);
    finish();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByText("Made and checked date unknown.", { exact: true })).toBeVisible();
    await expect(page.locator("#backup-folder-description")).toHaveText("D:\\Archive Backups");
    expect(starts).toHaveLength(1);
  } finally {
    finish();
  }
});

test("backup folder dialog dismisses on the backdrop only without a draft @mobile", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await page.route("**/api/system/backup/status", (route) =>
    route.fulfill({ json: { backup: { state: "idle" }, destinationReviewSupported: true } }),
  );
  const dialog = await openFolderDialog(page);
  const trigger = page.getByRole("button", { name: "Change folder…", exact: true });
  await dialog.getByRole("heading", { name: "Use another backup folder", exact: true }).click();
  await expect(dialog).toBeVisible();
  const bounds = await dialog.boundingBox();
  expect(bounds).not.toBeNull();
  // Pointerdown on the dialog's own padding, release on the backdrop: the
  // pointer did not start on the backdrop, so this is not a dismissal.
  await page.mouse.move(bounds!.x + 4, bounds!.y + 4);
  await page.mouse.down();
  await page.mouse.move(4, 4, { steps: 4 });
  await page.mouse.up();
  await expect(dialog).toBeVisible();
  const input = dialog.getByLabel("Local folder path");
  await input.fill("D:\\Draft folder");
  await page.mouse.click(4, 4);
  await expect(dialog, "a typed folder path keeps the dialog open").toBeVisible();
  await input.fill("");
  await page.mouse.click(4, 4);
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();
});

test("backup folder UI cancels an in-flight review and keeps the draft", async ({ page }) => {
  await page.route("**/api/system/backup/status", (route) =>
    route.fulfill({ json: { backup: { state: "idle" }, destinationReviewSupported: true } }),
  );
  let release!: () => void;
  const held = new Promise<void>((done) => {
    release = done;
  });
  let started!: () => void;
  const began = new Promise<void>((done) => {
    started = done;
  });
  await page.route("**/api/system/backup/destination/review", async (route) => {
    started();
    await held;
    await route.abort().catch(() => undefined);
  });
  try {
    const dialog = await openFolderDialog(page);
    const input = dialog.getByLabel("Local folder path");
    await input.fill("D:\\Cancel me");
    await dialog.getByRole("button", { name: "Review folder", exact: true }).click();
    await began;
    const cancel = dialog.getByRole("button", { name: "Cancel folder review", exact: true });
    await expect(cancel).toBeVisible();
    await cancel.click();
    await expect(cancel).toHaveCount(0);
    await expect(dialog.getByRole("button", { name: "Review folder", exact: true })).toBeEnabled();
    await expect(input).toHaveValue("D:\\Cancel me");
    await expect(dialog.getByRole("alert")).toContainText("cancelled");
    release();
    await expect(dialog.getByRole("region", { name: "Reviewed backup folder" })).toHaveCount(0);
  } finally {
    release();
  }
});

test("backup folder UI ignores obsolete review replies and retains the draft through malformed/offline retry", async ({
  page,
}) => {
  // Make the old transport deliberately ignore AbortController so this proves
  // the component also ignores an obsolete response that actually arrives.
  await page.addInitScript(() => {
    const original = window.fetch.bind(window);
    window.fetch = (input, init) =>
      typeof input === "string" && input.endsWith("/api/system/backup/destination/review")
        ? original(input, { ...init, signal: undefined })
        : original(input, init);
  });
  await page.route("**/api/system/backup/status", (route) =>
    route.fulfill({ json: { backup: { state: "idle" }, destinationReviewSupported: true } }),
  );
  let oldRoute: Route | undefined;
  let announce!: () => void;
  const began = new Promise<void>((done) => {
    announce = done;
  });
  let mode: "old" | "malformed" | "offline" | "valid" = "old";
  let starts = 0;
  await page.route("**/api/system/backup", (route) => {
    starts++;
    return route.abort();
  });
  await page.route("**/api/system/backup/destination/review", async (route) => {
    const { directory } = route.request().postDataJSON();
    if (mode === "old") {
      oldRoute = route;
      announce();
      return;
    }
    if (mode === "offline") return route.abort("connectionfailed");
    await route.fulfill({
      json:
        mode === "malformed"
          ? { ...reviewed(directory), capacity: { ...capacity, availableBytes: "unknown" } }
          : reviewed(directory),
    });
  });
  const dialog = await openFolderDialog(page);
  const input = dialog.getByLabel("Local folder path");
  await input.fill("C:\\Old folder");
  await dialog.getByRole("button", { name: "Review folder", exact: true }).click();
  await began;
  await expect(dialog.getByRole("status").filter({ hasText: "Checking the folder" })).toBeVisible();
  await input.fill("D:\\New folder");
  mode = "malformed";
  await dialog.getByRole("button", { name: "Review folder", exact: true }).click();
  await expect(dialog.getByRole("alert")).toBeVisible();
  const oldReturned = page.waitForResponse(
    (response) =>
      response.url().endsWith("/api/system/backup/destination/review") &&
      response.request().postDataJSON().directory === "C:\\Old folder",
  );
  await oldRoute!.fulfill({ json: reviewed("C:\\Old folder") });
  await (await oldReturned).finished();
  await page.evaluate(
    () => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))),
  );
  await expect(dialog.getByRole("region", { name: "Reviewed backup folder" })).toHaveCount(0);
  await expect(input).toHaveValue("D:\\New folder");
  mode = "offline";
  await dialog.getByRole("button", { name: "Review folder", exact: true }).click();
  await expect(dialog.getByRole("alert")).toBeVisible();
  await expect(input).toHaveValue("D:\\New folder");
  mode = "valid";
  await dialog.getByRole("button", { name: "Review folder", exact: true }).click();
  await expect(dialog.getByRole("region", { name: "Reviewed backup folder" })).toContainText("D:\\New folder");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Change folder…", exact: true })).toBeFocused();
  expect(starts).toBe(0);
});

test("backup folder UI reconciles a lost start acknowledgement without retrying the backup", async ({ page }) => {
  let backup: Record<string, unknown> = { state: "idle" };
  let statusReads = 0;
  let starts = 0;
  await page.route("**/api/system/backup/status", (route) => {
    statusReads++;
    return route.fulfill({ json: { backup, destinationReviewSupported: true } });
  });
  await page.route("**/api/system/backup/destination/review", (route) =>
    route.fulfill({ json: reviewed("D:\\Archive Backups") }),
  );
  await page.route("**/api/system/backup", (route) => {
    starts++;
    backup = { state: "running", fileName: "accepted.bundle", destinationDirectory: "D:\\Archive Backups" };
    return route.abort("connectionfailed");
  });
  const dialog = await openFolderDialog(page);
  await dialog.getByLabel("Local folder path").fill("D:\\Archive Backups");
  await dialog.getByRole("button", { name: "Review folder", exact: true }).click();
  await expect(dialog.getByRole("button", { name: "Create one-time backup here", exact: true })).toBeEnabled();
  const before = statusReads;
  await dialog.getByRole("button", { name: "Create one-time backup here", exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText("request was not confirmed");
  expect(statusReads).toBeGreaterThan(before);
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await expect(page.getByText("Creating and verifying backup", { exact: true })).toBeVisible();
  backup = { state: "succeeded", fileName: "accepted.bundle", destinationDirectory: "D:\\Archive Backups" };
  await expect(page.getByText("Made and checked date unknown.", { exact: true })).toBeVisible();
  expect(starts).toBe(1);
});

test("accepted backup returns focus to Settings Close when its folder trigger becomes disabled", async ({ page }) => {
  let backup: Record<string, unknown> = { state: "idle" };
  await page.route("**/api/system/backup/status", (route) =>
    route.fulfill({ json: { backup, destinationReviewSupported: true } }),
  );
  await page.route("**/api/system/backup/destination/review", (route) =>
    route.fulfill({ json: reviewed("D:\\Authored backup") }),
  );
  await page.route("**/api/system/backup", (route) => {
    backup = { state: "running" };
    return route.fulfill({ status: 202, json: { backup, destinationReviewSupported: true } });
  });
  const dialog = await openFolderDialog(page);
  await dialog.getByLabel("Local folder path").fill("D:\\Authored backup");
  await dialog.getByRole("button", { name: "Review folder", exact: true }).click();
  await dialog.getByRole("button", { name: "Create one-time backup here", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Change folder…", exact: true })).toBeDisabled();
  await expect(page.locator("#settings-overlay").getByRole("button", { name: "Close", exact: true })).toBeFocused();
});

test("automatic backups saves by keyboard and reloads the persisted setting without starting a backup", async ({
  page,
}) => {
  let enabled = true;
  let writes = 0;
  let starts = 0;
  await page.route("**/api/system/backup/auto/status", (route) =>
    route.fulfill({ json: { supported: true, enabled, state: "skipped", reason: "Authored unavailable folder" } }),
  );
  await page.route("**/api/system/backup/auto", async (route) => {
    expect(route.request().method()).toBe("POST");
    expect(route.request().headers()["x-mtg-tool-write-token"]).toBeTruthy();
    enabled = route.request().postDataJSON().enabled;
    writes++;
    await route.fulfill({ json: { supported: true, enabled } });
  });
  await page.route("**/api/system/backup", async (route) => {
    starts++;
    await route.abort();
  });
  await page.goto("/");
  let maintenance = await openMaintenanceTool(page, "Backups");
  const control = maintenance.getByRole("switch", { name: "Back up by itself", exact: true });
  await expect(control).toBeChecked();
  await control.focus();
  await control.press("Space");
  await expect(control).not.toBeChecked();
  expect(writes).toBe(1);
  await page.reload();
  maintenance = await openMaintenanceTool(page, "Backups");
  await expect(maintenance.getByRole("switch", { name: "Back up by itself", exact: true })).not.toBeChecked();
  expect(starts).toBe(0);
});
