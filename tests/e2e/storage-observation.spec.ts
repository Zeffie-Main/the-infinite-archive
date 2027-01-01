import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import {
  closeMaintenance,
  maintenanceGear,
  settingsNavItem,
  maintenancePopover,
  openMaintenance,
  openMaintenanceTool,
} from "./maintenance-helpers.js";

const JOB_ID = "ff810811-fae3-4e9c-97fc-12e6505daf7d";
const SNAPSHOT_KEY = "a".repeat(64);

function category(bytes: number, files: number, directories: number, containers: number) {
  return { bytes, files, directories, containers };
}

const DISK_USE = {
  driveFreeBytes: 100 * 1024 * 1024,
  kinds: { userStore: 1024, catalog: 3072, media: 4096, rules: 5120, backups: 6144, other: 7168 },
};

function succeededStatus({
  enrolled = true,
  currentBytes = 1536,
  diskUse = DISK_USE,
}: {
  enrolled?: boolean;
  currentBytes?: number;
  diskUse?: unknown;
} = {}) {
  return {
    supported: true,
    observation: {
      state: "succeeded",
      completedAt: "2026-10-21T12:05:00.000Z",
      result: {
        scope: "managed-recovery-only",
        enrolled,
        observedAt: "2026-10-21T12:05:00.000Z",
        snapshotKey: SNAPSHOT_KEY,
        currentPinId: enrolled ? "pin-current-a" : null,
        retirementPending: false,
        interrupted: enrolled,
        currentVerifiedAt: enrolled ? "2026-10-20T09:30:00.000Z" : null,
        categories: {
          currentRecovery: enrolled ? category(currentBytes, 3, 2, 1) : category(0, 0, 0, 0),
          pendingRetirement: category(0, 0, 0, 0),
          interruptedCandidates: enrolled ? category(2048, 1, 0, 1) : category(0, 0, 0, 0),
          managedMetadata: enrolled ? category(512, 2, 1, 1) : category(0, 0, 0, 0),
        },
        diskUse,
      },
    },
  };
}

const idleStatus = { supported: true, observation: { state: "idle" } };

const runningStatus = {
  supported: true,
  observation: {
    state: "running",
    jobId: JOB_ID,
    startedAt: "2026-10-21T12:00:00.000Z",
    cancelRequested: false,
  },
};

const stoppingStatus = {
  supported: true,
  observation: {
    state: "running",
    jobId: JOB_ID,
    startedAt: "2026-10-21T12:00:00.000Z",
    cancelRequested: true,
  },
};

const failedStatus = {
  supported: true,
  observation: {
    state: "failed",
    completedAt: "2026-10-21T12:06:00.000Z",
    error: "The observer child exited before publishing a summary.",
  },
};

const cancelledStatus = {
  supported: true,
  observation: { state: "cancelled", completedAt: "2026-10-21T12:07:00.000Z" },
};

async function mockMaintenanceBase(page: Page) {
  await page.route("**/api/catalog/status", (route) =>
    route.fulfill({ json: { active: null, refresh: { state: "idle" } } }),
  );
  await page.route("**/api/rules-data/status", (route) =>
    route.fulfill({ json: { supported: true, active: null, refresh: { state: "idle" } } }),
  );
  await page.route("**/api/system/backup/status", (route) =>
    route.fulfill({ json: { backup: { state: "idle" }, destinationReviewSupported: true } }),
  );
  await page.route("**/api/media/status", (route) =>
    route.fulfill({ json: { cache: { configured: true }, hydrate: { state: "idle" } } }),
  );
  await page.route("**/api/collection/status", (route) =>
    route.fulfill({
      json: { sourceNamespace: "primary-collection", activeSnapshotId: "ff810811-fae3-4e9c-97fc-12e6505daf7d" },
    }),
  );
}

async function mockStorageStatus(page: Page, current: () => unknown) {
  await page.route("**/api/system/storage/status", (route) => route.fulfill({ json: current() }));
}

async function openStorageDetails(popover: ReturnType<typeof maintenancePopover>) {
  const details = popover.locator('[data-maintenance-view="storage"] details.settings-details');
  if ((await details.getAttribute("open")) === null) await details.locator("summary").click();
}

test("status reads never start work; Measure is explicit, single and renders managed categories only", async ({
  page,
}) => {
  let storage: unknown = idleStatus;
  let starts = 0;
  let releaseStart: (() => void) | undefined;
  let statusReads = 0;
  await mockMaintenanceBase(page);
  await page.route("**/api/system/storage/status", (route) => {
    statusReads += 1;
    return route.fulfill({ json: storage });
  });
  await page.route("**/api/system/storage/observe", async (route) => {
    starts += 1;
    // Hold the acknowledgement so a second synchronous click overlaps a pending start.
    await new Promise<void>((resolve) => {
      releaseStart = resolve;
    });
    storage = runningStatus;
    return route.fulfill({ status: 202, json: storage });
  });

  await page.goto("/#cards");
  await page.waitForTimeout(350);
  expect(starts, "loading the app and its status GETs must not start observation").toBe(0);
  expect(statusReads).toBeGreaterThanOrEqual(1);

  const popover = await openMaintenanceTool(page, "Disk space");
  await expect(popover.getByText("Not measured yet", { exact: true })).toBeVisible();
  await expect(popover.getByText("Press Measure to see how much room the app takes.", { exact: true })).toBeVisible();
  const measure = popover.getByRole("button", { name: "Measure", exact: true });
  await measure.evaluate((element: HTMLElement) => {
    element.click();
    element.click();
  });
  await expect.poll(() => starts).toBe(1);
  releaseStart?.();
  await expect(popover.getByText("Measuring…", { exact: true })).toBeVisible();

  storage = succeededStatus();
  await openStorageDetails(popover);
  await expect(popover.getByText("Current backup", { exact: true })).toBeVisible();
  await expect(popover.getByText("Backup records", { exact: true })).toBeVisible();
  await expect(popover.getByText("1.5 KiB", { exact: true })).toBeVisible();
  await expect(popover.getByText("2.0 KiB", { exact: true })).toBeVisible();
  await expect(popover.getByText("512 B", { exact: true })).toBeVisible();
  await expect(popover.getByText("3 files · 2 folders · 1 sets", { exact: true })).toBeVisible();
  await expect(popover.getByText(/^Measured:/u)).toBeVisible();
  await expect(popover.getByText(/^Last checked backup:/u)).toBeVisible();
  await expect(
    popover.getByText("This is the saved date of that check. Measuring does not check the backup again.", {
      exact: true,
    }),
  ).toBeVisible();
  await expect(popover.getByText("not other files on the drive", { exact: false })).toBeVisible();
  const appUse = popover.getByLabel("Disk space by kind");
  for (const label of [
    "Binders, decks and wishlists",
    "Card list and prices",
    "Card pictures",
    "Rules files",
    "Backups",
    "Other app files",
  ])
    await expect(appUse.getByText(label, { exact: true })).toBeVisible();
  await expect(appUse.getByText("1.0 KiB", { exact: true })).toBeVisible();
  await expect(appUse.getByText("7.0 KiB", { exact: true })).toBeVisible();
  await expect(popover.getByText("Drive free space: 100.0 MiB", { exact: true })).toBeVisible();
  const accessibility = await new AxeBuilder({ page }).include(".managed-storage").analyze();
  expect(accessibility.violations).toEqual([]);
  expect(starts).toBe(1);
});

test("an unreadable app storage kind shows Unknown, never a fabricated zero", async ({ page }) => {
  await mockMaintenanceBase(page);
  await mockStorageStatus(page, () =>
    succeededStatus({
      diskUse: {
        driveFreeBytes: null,
        kinds: { userStore: 0, catalog: 0, media: null, rules: 0, backups: 0, other: null },
      },
    }),
  );

  await page.goto("/#cards");
  const popover = await openMaintenanceTool(page, "Disk space");
  await expect(popover.getByLabel("Disk space by group").getByText("not measured", { exact: true })).toHaveCount(2);
  await openStorageDetails(popover);
  const appUse = popover.getByLabel("Disk space by kind");
  await expect(appUse.getByText("Unknown", { exact: true })).toHaveCount(2);
  await expect(appUse.getByText("0 B", { exact: true })).toHaveCount(4);
  await expect(popover.getByText("Drive free space: Unknown", { exact: true })).toBeVisible();
});

test("an unenrolled service reports no managed measurement and makes no protection claim", async ({ page }) => {
  await mockMaintenanceBase(page);
  await mockStorageStatus(page, () => succeededStatus({ enrolled: false }));

  await page.goto("/#cards");
  const popover = await openMaintenanceTool(page, "Disk space");
  await expect(popover.getByText("No managed backup folder is enrolled.", { exact: true })).toHaveCount(0);
  await openStorageDetails(popover);
  await expect(
    popover.getByText(/^The app does not replace old backups in a folder, so there are no backup figures\. Measured /u),
  ).toBeVisible();
  await expect(popover.getByText("Current backup", { exact: true })).toHaveCount(0);
  await expect(popover.getByText(/protected/iu)).toHaveCount(0);
  await expect(popover.getByText(/recovery verified/iu)).toHaveCount(0);
});

test("unsupported and unavailable storage layouts stay honest and inert", async ({ page }) => {
  await mockMaintenanceBase(page);
  let storageResponse: { status: number; body: unknown } = {
    status: 200,
    body: {
      supported: false,
      reason: "Managed backup storage layout is not supported on this volume.",
      observation: { state: "idle" },
    },
  };
  await page.route("**/api/system/storage/status", (route) =>
    route.fulfill({ status: storageResponse.status, json: storageResponse.body }),
  );

  await page.goto("/#cards");
  let popover = await openMaintenanceTool(page, "Disk space");
  await expect(popover.getByText("Disk space can't be measured here.", { exact: true })).toBeVisible();
  await expect(
    popover.getByText("Managed backup storage layout is not supported on this volume.", {
      exact: true,
    }),
  ).toBeVisible();
  await expect(popover.getByRole("button", { name: /^Measure/u })).toHaveCount(0);
  await closeMaintenance(page);

  storageResponse = { status: 404, body: { error: "Request failed (404)" } };
  await page.reload();
  popover = await openMaintenanceTool(page, "Disk space");
  await expect(
    popover.getByText("Managed storage observation is not available in this app version.", { exact: true }),
  ).toBeVisible();
  await expect(popover.getByRole("button", { name: /^Measure/u })).toHaveCount(0);
  await closeMaintenance(page);

  storageResponse = { status: 501, body: { error: "Managed storage provider is not configured." } };
  await page.reload();
  popover = await openMaintenanceTool(page, "Disk space");
  await expect(popover.getByText("Managed storage provider is not configured.", { exact: true })).toBeVisible();
  await expect(popover.getByRole("button", { name: /^Measure/u })).toHaveCount(0);
});

test("a failed measurement hides the old result and Retry starts exactly one new observation", async ({ page }) => {
  let storage: unknown = succeededStatus({ currentBytes: 9 * 1024 * 1024 });
  let starts = 0;
  await mockMaintenanceBase(page);
  await mockStorageStatus(page, () => storage);
  await page.route("**/api/system/storage/observe", (route) => {
    starts += 1;
    storage = runningStatus;
    return route.fulfill({ status: 202, json: storage });
  });

  await page.goto("/#cards");
  const popover = await openMaintenanceTool(page, "Disk space");
  await openStorageDetails(popover);
  await expect(popover.getByText("9.0 MiB", { exact: true })).toBeVisible();

  await popover.getByRole("button", { name: "Measure again", exact: true }).click();
  await expect(popover.getByText("Measuring…", { exact: true })).toBeVisible();
  await expect(popover.getByText("9.0 MiB", { exact: true })).toHaveCount(0);

  storage = failedStatus;
  await expect(popover.getByText("Measuring failed", { exact: true })).toBeVisible();
  await expect(
    popover.getByText("The observer child exited before publishing a summary.", {
      exact: true,
    }),
  ).toBeVisible();
  await expect(popover.getByText("9.0 MiB", { exact: true })).toHaveCount(0);
  await expect(popover.getByRole("button", { name: "Try again", exact: true })).toBeVisible();

  storage = runningStatus;
  await popover.getByRole("button", { name: "Try again", exact: true }).click();
  await expect(popover.getByText("Measuring…", { exact: true })).toBeVisible();
  storage = succeededStatus({ currentBytes: 3 * 1024 * 1024 });
  await openStorageDetails(popover);
  await expect(popover.getByText("3.0 MiB", { exact: true })).toBeVisible();
  await expect(popover.getByText("9.0 MiB", { exact: true })).toHaveCount(0);
  expect(starts).toBe(2);
});

test("a cancellation acknowledgement stays running until the observer settles", async ({ page }) => {
  let storage: unknown = idleStatus;
  let starts = 0;
  let cancels = 0;
  let statusReads = 0;
  await mockMaintenanceBase(page);
  await page.route("**/api/system/storage/status", (route) => {
    statusReads += 1;
    return route.fulfill({ json: storage });
  });
  await page.route("**/api/system/storage/observe", (route) => {
    starts += 1;
    storage = runningStatus;
    return route.fulfill({ status: 202, json: storage });
  });
  await page.route("**/api/system/storage/observe/cancel", (route) => {
    cancels += 1;
    storage = stoppingStatus;
    return route.fulfill({ status: 202, json: storage });
  });

  await page.goto("/#cards");
  const popover = await openMaintenanceTool(page, "Disk space");
  await popover.getByRole("button", { name: "Measure", exact: true }).click();
  await expect(popover.getByRole("button", { name: "Stop", exact: true })).toBeVisible();

  await popover.getByRole("button", { name: "Stop", exact: true }).click();
  await expect(popover.getByRole("heading", { name: "Stopping…", exact: true })).toBeVisible();
  const stopping = popover.getByRole("button", { name: "Stopping…", exact: true });
  await expect(stopping).toBeDisabled();
  await expect(popover.getByText(/cancelled/iu)).toHaveCount(0);

  const readsBeforeSettlement = statusReads;
  await page.waitForTimeout(1_200);
  expect(statusReads, "the retained controller keeps polling while cancellation is pending").toBeGreaterThan(
    readsBeforeSettlement,
  );
  await expect(stopping).toBeVisible();

  storage = cancelledStatus;
  await expect(popover.getByText("Stopped. Nothing new was measured.", { exact: true })).toBeVisible();
  await expect(popover.getByRole("button", { name: "Measure", exact: true })).toBeVisible();
  expect(starts).toBe(1);
  expect(cancels).toBe(1);
});

test("a running observation survives close, route changes and a compact viewport @mobile", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 844 });
  await mockMaintenanceBase(page);
  await mockStorageStatus(page, () => runningStatus);

  await page.goto("/#cards");
  const popover = await openMaintenanceTool(page, "Disk space");
  const cancel = popover.getByRole("button", { name: "Stop", exact: true });
  await expect(cancel).toBeVisible();
  await expect(popover.getByRole("heading", { name: "Disk space", level: 3 })).toBeVisible();

  const geometry = await popover.evaluate((element) => ({
    noHorizontalScroll: element.scrollWidth <= element.clientWidth,
    documentFits: document.documentElement.scrollWidth <= document.documentElement.clientWidth,
    storageFits: [...element.querySelectorAll<HTMLElement>(".managed-storage, .managed-storage__category")].every(
      (item) => item.getBoundingClientRect().right <= element.getBoundingClientRect().right + 1,
    ),
  }));
  expect(geometry.noHorizontalScroll).toBe(true);
  expect(geometry.documentFits).toBe(true);
  expect(geometry.storageFits).toBe(true);

  await cancel.focus();
  await expect(cancel).toBeFocused();
  await closeMaintenance(page);
  await expect(maintenanceGear(page)).toHaveAttribute("aria-expanded", "false");
  await expect(page.locator("#maintenance-gear-status")).toContainText("Running");

  await page.getByRole("link", { name: "Decks", exact: true }).click();
  await expect(maintenancePopover(page)).toBeHidden();
  await expect(page.locator("#maintenance-gear-status")).toContainText("Running");
  await expect(page.locator("#maintenance-gear-status")).toContainText("A maintenance job is running.");

  // The Settings entry starts on Card data; the running job remains in Storage.
  const reopened = await openMaintenance(page);
  await expect(reopened.getByRole("button", { name: "Back", exact: true })).toHaveCount(0);
  await expect(reopened.getByRole("heading", { level: 2 })).toHaveText("Settings");
  await expect(settingsNavItem(page, "Disk space")).toContainText("Running");
  await settingsNavItem(page, "Disk space").click();
  await expect(reopened.locator(".settings-breadcrumb")).toHaveCount(0);
  await expect(reopened.getByRole("heading", { name: "Disk space", level: 3 })).toBeVisible();
  await expect(reopened.getByRole("button", { name: "Stop", exact: true })).toBeVisible();
  await expect(reopened.locator(".managed-storage")).toBeVisible();
});
