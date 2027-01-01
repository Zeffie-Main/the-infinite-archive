import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { openMaintenanceTool } from "./maintenance-helpers.js";

const folder = "D:\\Archive Backups";
const trash = "D:\\Project Trash";
const retiredPath = "D:\\Project Trash\\managed-retired-predecessor-1";

const notEnrolled = {
  supported: true,
  enrolled: false,
  destinationDirectory: folder,
  quarantineRoot: trash,
};

const enrolled = {
  supported: true,
  enrolled: true,
  destinationDirectory: folder,
  quarantineRoot: trash,
  enrolledAt: "2026-10-22T12:00:00.000Z",
};

async function mockMaintenanceBase(page: Page) {
  await page.route("**/api/catalog/status", (route) =>
    route.fulfill({ json: { active: null, refresh: { state: "idle" } } }),
  );
  await page.route("**/api/rules-data/status", (route) =>
    route.fulfill({ json: { supported: true, active: null, refresh: { state: "idle" } } }),
  );
  await page.route("**/api/media/status", (route) =>
    route.fulfill({ json: { cache: { configured: true }, hydrate: { state: "idle" } } }),
  );
  await page.route("**/api/system/storage/status", (route) =>
    route.fulfill({ json: { supported: true, observation: { state: "idle" } } }),
  );
  await page.route("**/api/collection/status", (route) =>
    route.fulfill({
      json: { sourceNamespace: "primary-collection", activeSnapshotId: "ff810811-fae3-4e9c-97fc-12e6505daf7d" },
    }),
  );
}

function replacementSection(page: Page) {
  return page.getByRole("region", { name: "Keep only the newest backup", exact: true });
}

const explanation = "Each new verified backup permanently deletes the previous one.";

test("replacement turns on only after an explicit confirmation and names the enrolled folder", async ({ page }) => {
  let enrollment: unknown = notEnrolled;
  const confirmations: unknown[] = [];
  await mockMaintenanceBase(page);
  await page.route("**/api/system/backup/status", (route) =>
    route.fulfill({ json: { backup: { state: "idle" }, destinationReviewSupported: true } }),
  );
  await page.route("**/api/system/backup/managed/status", (route) => route.fulfill({ json: enrollment }));
  await page.route("**/api/system/backup/managed/enroll", async (route) => {
    confirmations.push(route.request().postDataJSON());
    enrollment = enrolled;
    return route.fulfill({ json: enrollment });
  });

  await page.goto("/#cards");
  const popover = await openMaintenanceTool(page, "Backups");
  const section = replacementSection(page);
  await expect(section.getByRole("heading", { name: "Keep only the newest backup", exact: true })).toBeVisible();
  await expect(section.getByText(explanation, { exact: true })).toBeVisible();
  await expect(section.getByText(`Backup folder: ${folder}`, { exact: true })).toBeVisible();

  const confirm = section.getByRole("checkbox", {
    name: "Replace the previous backup when a new backup is verified",
    exact: true,
  });
  const turnOn = section.getByRole("button", { name: "Turn on replacement for this folder", exact: true });
  await expect(confirm).not.toBeChecked();
  await expect(turnOn).toBeDisabled();
  await confirm.check();
  await expect(turnOn).toBeEnabled();
  await turnOn.click();

  await expect(section.getByText(`On for ${folder}`, { exact: true })).toBeVisible();
  await expect(section.getByRole("button", { name: `Stop managing ${folder}`, exact: true })).toBeVisible();
  expect(confirmations).toEqual([{ confirm: true }]);
  await expect(section.getByRole("heading", { name: "Keep only the newest backup", exact: true })).toBeFocused();
  // The retired/unrelated backup card above is untouched by enrollment.
  await expect(popover.getByRole("button", { name: "Back up now", exact: true })).toBeVisible();
});

test("an enrolled folder explains permanent replacement", async ({ page }) => {
  let enrollment: unknown = enrolled;
  const confirmations: unknown[] = [];
  await mockMaintenanceBase(page);
  await page.route("**/api/system/backup/status", (route) =>
    route.fulfill({ json: { backup: { state: "idle" }, destinationReviewSupported: true } }),
  );
  await page.route("**/api/system/backup/managed/status", (route) => route.fulfill({ json: enrollment }));
  await page.route("**/api/system/backup/managed/unenroll", async (route) => {
    confirmations.push(route.request().postDataJSON());
    enrollment = notEnrolled;
    return route.fulfill({ json: enrollment });
  });

  await page.goto("/#cards");
  await openMaintenanceTool(page, "Backups");
  const section = replacementSection(page);
  await expect(section.getByText(`On for ${folder}`, { exact: true })).toBeVisible();
  await expect(
    section.getByText(explanation, {
      exact: true,
    }),
  ).toBeVisible();
  await section.getByRole("button", { name: `Stop managing ${folder}`, exact: true }).click();

  await expect(section.getByText(explanation, { exact: true })).toBeVisible();
  await expect(section.getByRole("checkbox", { name: /^Replace the previous backup/u })).not.toBeChecked();
  expect(confirmations).toEqual([{ confirm: true }]);
  await expect(section.getByRole("heading", { name: "Keep only the newest backup", exact: true })).toBeFocused();
});

test("replacement controls are disabled while a backup runs and show the server's 409 message", async ({ page }) => {
  let backup: Record<string, unknown> = { state: "running", fileName: "running.bundle" };
  await mockMaintenanceBase(page);
  await page.route("**/api/system/backup/status", (route) =>
    route.fulfill({ json: { backup, destinationReviewSupported: true } }),
  );
  await page.route("**/api/system/backup/managed/status", (route) => route.fulfill({ json: notEnrolled }));
  await page.route("**/api/system/backup/managed/enroll", (route) =>
    route.fulfill({
      status: 409,
      json: { error: "Wait for the current maintenance job, review or storage observation" },
    }),
  );

  await page.goto("/#cards");
  await openMaintenanceTool(page, "Backups");
  const section = replacementSection(page);
  const confirm = section.getByRole("checkbox", { name: /^Replace the previous backup/u });
  await expect(confirm).toBeDisabled();
  await expect(
    section.getByText("Wait until the running update, backup or check has finished.", {
      exact: true,
    }),
  ).toBeVisible();

  // The writer settles; the same shared poller now reports an idle backup.
  backup = { state: "idle" };
  await expect(confirm).toBeEnabled({ timeout: 5_000 });
  await confirm.check();
  await section.getByRole("button", { name: "Turn on replacement for this folder", exact: true }).click();
  const alert = section.getByRole("alert");
  await expect(alert).toHaveText("Wait for the current maintenance job, review or storage observation");
  await expect(confirm).not.toBeChecked();
  await expect(
    section.getByRole("button", { name: "Turn on replacement for this folder", exact: true }),
  ).toBeDisabled();
  await expect(section.getByText(`On for ${folder}`, { exact: true })).toHaveCount(0);
});

const replacementOutcomes = [
  { result: { status: "deleted" }, text: "The previous backup was deleted." },
  {
    result: { status: "absent" },
    text: "The previous backup is absent from the selected folder. Deletion could not be confirmed.",
  },
  {
    result: {
      status: "retired",
      safeToDelete: true,
      quarantinePath: retiredPath,
      receiptPath: `${retiredPath}.receipt.json`,
    },
    text: `The previous backup was moved to ${retiredPath}; you can delete it.`,
  },
] as const;

for (const { result, text } of replacementOutcomes) {
  test(`a verified backup reports the ${result.status} predecessor outcome`, async ({ page }) => {
    await mockMaintenanceBase(page);
    await page.route("**/api/system/backup/status", (route) =>
      route.fulfill({
        json: {
          backup: {
            state: "succeeded",
            fileName: "mtg-tool-new.bundle",
            managed: true,
            managedReplacement: result,
          },
          destinationReviewSupported: true,
        },
      }),
    );
    await page.route("**/api/system/backup/managed/status", (route) => route.fulfill({ json: enrolled }));

    await page.goto("/#cards");
    await openMaintenanceTool(page, "Backups");
    const section = replacementSection(page);
    await expect(section.getByText(text, { exact: true })).toBeVisible();
  });
}

test("a pending replacement keeps the new backup safe and quotes the reason", async ({ page }) => {
  await mockMaintenanceBase(page);
  await page.route("**/api/system/backup/status", (route) =>
    route.fulfill({
      json: {
        backup: {
          state: "succeeded",
          fileName: "mtg-tool-new.bundle",
          managed: true,
          managedReplacement: {
            status: "pending",
            safeToDelete: false,
            reason: "The previous backup is open in another program",
            sourcePath: `${folder}\\mtg-tool-old.bundle`,
          },
        },
        destinationReviewSupported: true,
      },
    }),
  );
  await page.route("**/api/system/backup/managed/status", (route) => route.fulfill({ json: enrolled }));

  await page.goto("/#cards");
  await openMaintenanceTool(page, "Backups");
  await expect(
    replacementSection(page).getByText(
      "The previous backup still needs attention. The previous backup is open in another program. Your new backup is safe.",
      { exact: true },
    ),
  ).toBeVisible();
});

test("an unsupported layout shows one line and no controls", async ({ page }) => {
  const reason = "This installation cannot remember a backup folder, so managed replacement is unavailable.";
  await mockMaintenanceBase(page);
  await page.route("**/api/system/backup/status", (route) =>
    route.fulfill({ json: { backup: { state: "idle" }, destinationReviewSupported: true } }),
  );
  await page.route("**/api/system/backup/managed/status", (route) =>
    route.fulfill({ json: { supported: false, reason } }),
  );

  await page.goto("/#cards");
  await openMaintenanceTool(page, "Backups");
  const section = replacementSection(page);
  await expect(section.getByText(reason, { exact: true })).toBeVisible();
  await expect(section.getByRole("checkbox")).toHaveCount(0);
  await expect(section.getByRole("button", { name: /replacement|Turn off/iu })).toHaveCount(0);
});

test("replacement fits a narrow mobile layout and works from the keyboard @mobile", async ({ page }) => {
  let enrollment: unknown = {
    ...notEnrolled,
    destinationDirectory: `D:\\${"very-long-backup-folder-name-".repeat(4)}`,
    quarantineRoot: `D:\\${"very-long-trash-folder-name-".repeat(4)}`,
  };
  await page.setViewportSize({ width: 390, height: 844 });
  await mockMaintenanceBase(page);
  await page.route("**/api/system/backup/status", (route) =>
    route.fulfill({ json: { backup: { state: "idle" }, destinationReviewSupported: true } }),
  );
  await page.route("**/api/system/backup/managed/status", (route) => route.fulfill({ json: enrollment }));
  await page.route("**/api/system/backup/managed/enroll", (route) => {
    enrollment = enrolled;
    return route.fulfill({ json: enrollment });
  });

  await page.goto("/#cards");
  await openMaintenanceTool(page, "Backups");
  const section = replacementSection(page);
  await expect(section).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(await section.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);

  const accessibility = await new AxeBuilder({ page }).include(".backup-replacement").analyze();
  expect(accessibility.violations).toEqual([]);

  const confirm = section.getByRole("checkbox", { name: /^Replace the previous backup/u });
  const turnOn = section.getByRole("button", { name: "Turn on replacement for this folder", exact: true });
  await confirm.focus();
  await page.keyboard.press("Space");
  await expect(confirm).toBeChecked();
  await page.keyboard.press("Tab");
  await expect(turnOn).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(section.getByText(`On for ${folder}`, { exact: true })).toBeVisible();
  await expect(section.getByRole("heading", { name: "Keep only the newest backup", exact: true })).toBeFocused();
});

test("one click turns automatic backups on for the saved folder and it stays on after a reload", async ({ page }) => {
  let enrollment: object = { ...notEnrolled, automaticRetirement: true };
  let enabled = false;
  const writes: unknown[] = [];
  await mockMaintenanceBase(page);
  await page.route("**/api/system/backup/status", (route) =>
    route.fulfill({
      json: { backup: { state: "idle" }, destinationReviewSupported: true, configuredDirectory: folder },
    }),
  );
  await page.route("**/api/system/backup/managed/status", (route) => route.fulfill({ json: enrollment }));
  await page.route("**/api/system/backup/managed/enroll", (route) => {
    writes.push(route.request().postDataJSON());
    enrollment = enrolled;
    return route.fulfill({ json: enrollment });
  });
  await page.route("**/api/system/backup/auto/status", (route) =>
    route.fulfill({ json: { supported: true, enabled, state: "waiting" } }),
  );
  await page.route("**/api/system/backup/auto", (route) => {
    writes.push(route.request().postDataJSON());
    enabled = route.request().postDataJSON().enabled;
    return route.fulfill({ json: { supported: true, enabled } });
  });

  await page.goto("/#cards");
  let popover = await openMaintenanceTool(page, "Backups");
  await expect(popover.locator("#backup-folder-description")).toHaveText(folder);
  const toggle = popover.getByRole("switch", { name: "Back up by itself", exact: true });
  await expect(toggle).not.toBeChecked();
  await toggle.click();
  await expect(toggle).toBeChecked();
  expect(writes).toEqual([{ confirm: true }, { enabled: true }]);

  await page.reload();
  popover = await openMaintenanceTool(page, "Backups");
  await expect(popover.getByRole("switch", { name: "Back up by itself", exact: true })).toBeChecked();
  expect(writes).toHaveLength(2);
});
