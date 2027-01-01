import { readFile } from "node:fs/promises";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import {
  continueCollectionImport,
  expectCollectionImportSucceeded,
  resetMainCollection,
  revealCollectionImport,
} from "./collection-import-helpers.js";
import { openDeckAction } from "./deck-actions-helpers.js";
import {
  closeMaintenance,
  MAINTENANCE_TOOLS,
  type MaintenanceTool,
  maintenanceGear,
  settingsNavItem,
  maintenancePopover,
  maintenanceSection,
  openMaintenance,
  openMaintenanceTool,
} from "./maintenance-helpers.js";

function maintenanceFixtureTitle(prefix: string, projectName: string) {
  return `${prefix}-${projectName}-${Date.now().toString(36)}`;
}

const MAINTENANCE_STATUS_PATHS = [
  "/api/catalog/status",
  "/api/rules-data/status",
  "/api/system/backup/status",
  "/api/media/status",
  "/api/collection/status",
];
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

const TOOL_ACTIONS: Array<[MaintenanceTool, string]> = [
  ["Card updates", "Update now"],
  ["Backups", "Back up now"],
  ["Offline pictures", "Save pictures"],
  ["Commander rules", "Refresh rules data"],
];

type MockedMaintenanceState = {
  catalog: string;
  backup?: string;
  media?: string;
  /** A progress record to publish with a running refresh, or a stale one. */
  progress?: unknown;
  startedAt?: string;
};

// Mock the maintenance status reads so a routine browser test can exercise
// running/terminal UI states without starting a real job. The payload satisfies
// the canonical shared contract, which the browser now validates strictly.
async function mockMaintenanceStatuses(page: Page, state: MockedMaintenanceState | (() => MockedMaintenanceState)) {
  const resolve = () => (typeof state === "function" ? state() : state);
  await page.route("**/api/catalog/status", (route) => {
    const current = resolve();
    return route.fulfill({
      json: {
        active: {
          snapshotId: "ff810811-fae3-4e9c-97fc-12e6505daf7d",
          provider: "scryfall",
          feed: "all_cards",
          providerUpdatedAt: "2026-09-12T12:00:00Z",
          retrievedAt: "2026-09-12T12:00:00Z",
          contentSha256: "ab".repeat(32),
        },
        refresh: {
          state: current.catalog,
          ...(current.startedAt ? { startedAt: current.startedAt } : {}),
          ...(current.progress === undefined ? {} : { progress: current.progress }),
        },
      },
    });
  });
  await page.route("**/api/system/backup/status", (route) =>
    route.fulfill({ json: { backup: { state: resolve().backup ?? "idle" } } }),
  );
  await page.route("**/api/media/status", (route) =>
    route.fulfill({ json: { cache: { configured: true }, hydrate: { state: resolve().media ?? "idle" } } }),
  );
}

const MIB = 1024 * 1024;

const STORAGE_DISK_USE = {
  driveFreeBytes: 100 * MIB,
  kinds: { userStore: 1024, catalog: 3072, media: 4096, rules: 5120, backups: 6144, other: 7168 },
};

// A succeeded storage observation without a managed backup enrollment: the
// app-use list is independent of whether managed recovery is set up.
async function mockStorageUse(page: Page) {
  await page.route("**/api/system/storage/status", (route) =>
    route.fulfill({
      json: {
        supported: true,
        observation: {
          state: "succeeded",
          completedAt: "2026-10-21T12:05:00.000Z",
          result: {
            scope: "managed-recovery-only",
            enrolled: false,
            observedAt: "2026-10-21T12:05:00.000Z",
            snapshotKey: "a".repeat(64),
            currentPinId: null,
            retirementPending: false,
            interrupted: false,
            currentVerifiedAt: null,
            categories: {
              currentRecovery: { containers: 0, files: 0, directories: 0, bytes: 0 },
              pendingRetirement: { containers: 0, files: 0, directories: 0, bytes: 0 },
              interruptedCandidates: { containers: 0, files: 0, directories: 0, bytes: 0 },
              managedMetadata: { containers: 0, files: 0, directories: 0, bytes: 0 },
            },
            diskUse: STORAGE_DISK_USE,
          },
        },
      },
    }),
  );
}

function measuredProgress(
  phase: string,
  counter?: { completed: number; total?: number; unit: string },
  step?: { current: number; total: number },
) {
  return {
    phase,
    phaseStartedAt: "2026-09-12T12:00:00.000Z",
    lastProgressAt: "2026-09-12T12:00:12.000Z",
    ...(counter ? { counter } : {}),
    ...(step ? { step } : {}),
  };
}

async function mockMetadataAbsent(page: Page) {
  await page.route("**/api/collection/named/collections", (route) =>
    route.fulfill({ json: { state: "unavailable", reason: "named-collection-metadata-absent" } }),
  );
}

test("Settings offers one retained view per tool on every route @mobile", async ({ page }, testInfo) => {
  const deckTitle = maintenanceFixtureTitle("maint", testInfo.project.name);
  await page.goto("/#decks");
  await expect(page.getByRole("heading", { name: "Decks", exact: true })).toBeVisible();
  const source = "// COMMANDER\n1 Fixture Dawn // Fixture Dusk (TST) 002a";
  const transfer = await page.evaluateHandle(
    ({ content, name }) => {
      const data = new DataTransfer();
      data.items.add(new File([content], `${name}.txt`, { type: "text/plain" }));
      return data;
    },
    { content: source, name: deckTitle },
  );
  await page.locator(".topbar").dispatchEvent("dragover", { dataTransfer: transfer });
  const pageDrop = page.locator(".deck-file-global-drop");
  await expect(pageDrop).toBeVisible();
  await pageDrop.dispatchEvent("drop", { dataTransfer: transfer });
  await page.getByRole("dialog", { name: "Import a deck" }).getByRole("button", { name: "Create deck" }).click();
  await expect(page.getByRole("heading", { name: deckTitle, exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Back to decks", exact: true }).click();
  const deckTile = page.getByRole("button", { name: new RegExp(`${deckTitle} Commander deck`, "i") });

  for (const view of ["cards", "collection", "decks"] as const) {
    await page.goto(`/#${view}`);
    const popover = await openMaintenanceTool(page, "Card updates");
    const section = maintenanceSection(page);
    // Exactly one retained section: never one copy per visited tab.
    await expect(section).toHaveCount(1);
    await expect(section).toBeVisible();
    await expect(section).toHaveAccessibleName("Data maintenance and recovery");
    await expect(section.locator(".eyebrow")).toHaveCount(0);
    // Settings keeps one heading and exposes all sections in its navigation.
    await expect(popover.getByRole("heading", { level: 2 })).toHaveCount(1);
    await expect(popover.getByRole("heading", { level: 2 })).toHaveText("Settings");
    await expect(page.getByText("Keep a safe copy.")).toHaveCount(0);
    await expect(page.getByText("Refresh & recovery")).toHaveCount(0);
    for (const tool of Object.keys(MAINTENANCE_TOOLS) as MaintenanceTool[]) {
      await expect(settingsNavItem(page, tool)).toBeVisible();
    }

    // Section navigation keeps binder export on the binder screen.
    for (const [tool, action] of TOOL_ACTIONS) {
      await openMaintenanceTool(page, tool);
      if (tool === "Commander rules") await popover.getByText("Troubleshooting", { exact: true }).click();
      await expect(settingsNavItem(page, tool)).toHaveAttribute("aria-current", "page");
      await expect(popover.getByRole("button", { name: action, exact: true })).toBeVisible();
      await expect(popover.getByRole("button", { name: "Back", exact: true })).toHaveCount(0);
      await expect(popover.getByRole("button", { name: "Close", exact: true })).toBeVisible();
      await expect(section.getByRole("heading", { name: "Collection export", exact: true })).toHaveCount(0);
      await expect(section.getByRole("button", { name: /Export collection|Export CSV|Download CSV/ })).toHaveCount(0);
      await expect(page.getByRole("dialog", { name: "Export collection", exact: true })).toHaveCount(0);
      await expect(section.getByRole("combobox", { name: "CSV format" })).toHaveCount(0);
      await expect(section.locator(".collection-export-action")).toHaveCount(0);
      if (tool === "Commander rules") await popover.getByText("Troubleshooting", { exact: true }).click();
    }
    await closeMaintenance(page);
  }

  // A dedicated deck route shows the same single retained section and home.
  await page.goto("/#decks");
  await deckTile.click();
  await expect(await openDeckAction(page, "Delete")).toBeVisible();
  expect(new URL(page.url()).hash).toMatch(/^#decks\/[0-9a-f-]{36}$/i);
  await openMaintenance(page);
  await expect(maintenanceSection(page)).toHaveCount(1);
  for (const tool of Object.keys(MAINTENANCE_TOOLS) as MaintenanceTool[]) {
    await expect(settingsNavItem(page, tool)).toBeVisible();
  }

  // The modal covers the viewport without inserting a second surface into the page.
  const placement = await page.evaluate(() => {
    const popover = document.querySelector<HTMLElement>("#settings-overlay");
    const section = popover?.querySelector(".data-safety");
    const box = popover?.getBoundingClientRect();
    return {
      tag: popover?.tagName ?? null,
      role: popover?.getAttribute("role") ?? null,
      hidden: popover?.hasAttribute("hidden") ?? true,
      nativeDialogOpen: document.querySelector("dialog[open]") !== null,
      bodyOverflow: getComputedStyle(document.body).overflow,
      sectionInside: Boolean(section),
      sectionStillInPage: Boolean(document.querySelector("main .data-safety")),
      withinViewport: Boolean(box) && box!.left >= 0 && box!.right <= document.documentElement.clientWidth + 1,
    };
  });
  expect(placement.tag).toBe("DIALOG");
  expect(placement.role).toBe("dialog");
  expect(placement.hidden).toBe(false);
  expect(placement.nativeDialogOpen).toBe(true);
  expect(placement.bodyOverflow).toBe("hidden");
  expect(placement.sectionInside).toBe(true);
  expect(placement.sectionStillInPage).toBe(false);
  expect(placement.withinViewport).toBe(true);
  await closeMaintenance(page);
});

test("tab changes keep one controller: no duplicate status pollers and no maintenance writes", async ({ page }) => {
  const counts = new Map<string, string[]>(MAINTENANCE_STATUS_PATHS.map((path) => [path, []]));
  const writes: string[] = [];
  const nonLoopback: string[] = [];
  await page.route("**/*", (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (!LOOPBACK_HOSTS.has(url.hostname)) {
      // Optional fixture artwork is unrelated to maintenance traffic. Abort it
      // without fetching; every other external request still fails the check.
      if (request.resourceType() === "image" && url.hostname === "svgs.scryfall.io" && url.pathname === "/sets/tst.svg")
        return route.abort("failed");
      nonLoopback.push(url.href);
      return route.abort("failed");
    }
    if (counts.has(url.pathname)) counts.get(url.pathname)!.push(url.href);
    if (request.method() === "POST" && /\/api\/(catalog|rules-data|system|media)\//.test(url.pathname))
      writes.push(url.pathname);
    return route.continue();
  });

  await page.goto("/#cards");
  await expect(maintenanceGear(page)).toHaveAttribute("aria-expanded", "false");
  // Nothing is running, so exactly one status read per endpoint happens.
  for (const path of MAINTENANCE_STATUS_PATHS) {
    await expect.poll(() => counts.get(path)!.length).toBe(1);
  }

  // Decks prefetches Explore and independently reads catalog identity once.
  for (const view of ["collection", "decks", "cards", "collection", "cards"] as const) {
    await page
      .getByRole("link", { name: view === "cards" ? "Cards" : view === "decks" ? "Decks" : "Collections", exact: true })
      .click();
    await expect(maintenanceGear(page)).toHaveAttribute("aria-expanded", "false");
  }
  await page.waitForTimeout(1_500);
  for (const path of MAINTENANCE_STATUS_PATHS) {
    expect(counts.get(path)!.length, `${path} has only its expected session reads`).toBe(
      path === "/api/catalog/status" ? 2 : 1,
    );
  }
  // No maintenance mutation was issued by merely visiting tabs, and the app never
  // reached outside loopback.
  expect(writes).toEqual([]);
  expect(nonLoopback).toEqual([]);
});

test("card data shows freshness, source, retrieval time and next action from the status read", async ({ page }) => {
  await mockMaintenanceStatuses(page, { catalog: "idle" });
  await page.goto("/#cards");
  const card = await openMaintenanceTool(page, "Card updates");
  const status = card.locator('[data-source-status="card-catalog"]');
  await expect(status).toHaveAttribute("data-source-freshness", "stale");
  await expect(card).toContainText("Your cards are out of date");
  await expect(status).toContainText("Last updated");
  await expect(status).not.toContainText("Scryfall");
  await expect(status).not.toContainText("Next:");
  const details = maintenanceSection(page).locator('[data-maintenance-view="card-data"] details.settings-details');
  await details.locator("summary").click();
  await expect(details).toContainText("Scryfall (all_cards), list of");
  await expect(details).toContainText("Update now when convenient.");
  await closeMaintenance(page);
});

test("Settings turns automatic card data refresh at start on and off and keeps the choice", async ({ page }) => {
  await mockMaintenanceStatuses(page, { catalog: "idle" });
  let enabled = true;
  const saved: unknown[] = [];
  await page.route("**/api/catalog/auto-refresh", (route) => {
    if (route.request().method() === "POST") {
      const body = route.request().postDataJSON() as { enabled: boolean };
      saved.push(body);
      enabled = body.enabled;
    }
    return route.fulfill({ json: { supported: true, enabled } });
  });
  await page.goto("/#cards");
  const section = await openMaintenanceTool(page, "Card updates");
  const toggle = section.getByRole("switch", { name: "Update by itself" });
  await expect(toggle).toBeChecked();
  await toggle.click();
  await expect(toggle).not.toBeChecked();
  expect(saved).toEqual([{ enabled: false }]);
  await page.reload();
  await expect(
    (await openMaintenanceTool(page, "Card updates")).getByRole("switch", {
      name: "Update by itself",
    }),
  ).not.toBeChecked();
});

test("Check for updates reports a newer card list and makes the existing Update now the next step @mobile", async ({
  page,
}) => {
  const active = {
    snapshotId: "ff810811-fae3-4e9c-97fc-12e6505daf7d",
    provider: "scryfall",
    feed: "all_cards",
    providerUpdatedAt: new Date(Date.now() - 60_000).toISOString(),
    retrievedAt: new Date().toISOString(),
    contentSha256: "ab".repeat(32),
  };
  const check = {
    result: "update-available",
    checkedAt: new Date().toISOString(),
    message: "A newer card list is available. Refresh full card and price data to install it.",
  };
  let checked = false;
  let refreshWrites = 0;
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/catalog/status")
      return route.fulfill({ json: { active, ...(checked ? { check } : {}), refresh: { state: "idle" } } });
    if (url.pathname === "/api/catalog/check") {
      checked = true;
      return route.fulfill({ json: { active, check, refresh: { state: "idle" } } });
    }
    if (url.pathname === "/api/catalog/refresh") {
      refreshWrites += 1;
      return route.fulfill({ status: 500, json: { error: "The check must not start a refresh." } });
    }
    if (url.pathname === "/api/catalog/verification")
      return route.fulfill({ status: 503, json: { error: "Verification unavailable" } });
    if (url.pathname === "/api/rules-data/status")
      return route.fulfill({ json: { supported: false, active: null, refresh: { state: "idle" } } });
    if (url.pathname === "/api/system/backup/status") return route.fulfill({ json: { backup: { state: "idle" } } });
    if (url.pathname === "/api/media/status")
      return route.fulfill({ json: { cache: { configured: true }, hydrate: { state: "idle" } } });
    if (url.pathname === "/api/collection/status")
      return route.fulfill({ json: { sourceNamespace: "primary-collection", activeSnapshotId: null } });
    return route.continue();
  });

  await page.goto("/#cards");
  await openMaintenanceTool(page, "Card updates");
  const card = maintenanceSection(page).locator('.settings-panel[data-settings-panel="card-data"]');
  const freshness = card.locator('[data-source-status="card-catalog"]');
  await expect(freshness).toHaveAttribute("data-source-freshness", "current");
  const checkButton = card.getByRole("button", { name: "Check for updates" });
  await checkButton.focus();
  await expect(checkButton).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(card.locator('[data-catalog-check="update-available"]')).toContainText(
    "A newer card list is available. Refresh full card and price data to install it.",
  );
  await expect(freshness).toHaveAttribute("data-source-freshness", "stale");
  const details = maintenanceSection(page).locator('[data-maintenance-view="card-data"] details.settings-details');
  await details.locator("summary").click();
  await expect(details).toContainText("Update now when convenient.");
  await expect(card.getByRole("button", { name: "Update now" })).toBeVisible();
  expect(refreshWrites, "the metadata check never starts a full refresh").toBe(0);
  await closeMaintenance(page);
});

test("a finished catalog refresh reloads the mounted collection once and mounts nothing else", async ({ page }) => {
  let catalogState = "running";
  const collectionReads: string[] = [];
  // One handler routes everything: Playwright runs only the most recently
  // registered match, so separate counters and mocks would shadow each other.
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/collection") collectionReads.push(url.href);
    if (url.pathname === "/api/catalog/status") {
      return route.fulfill({ json: { active: null, refresh: { state: catalogState } } });
    }
    if (url.pathname === "/api/system/backup/status") return route.fulfill({ json: { backup: { state: "idle" } } });
    if (url.pathname === "/api/media/status")
      return route.fulfill({ json: { cache: { configured: true }, hydrate: { state: "idle" } } });
    return route.continue();
  });

  await page.goto("/#cards");
  await expect(maintenanceGear(page)).toHaveAttribute("aria-expanded", "false");
  // While the refresh runs the provider polls, but Collection is NOT mounted and its
  // page is never fetched just to show maintenance.
  await page.waitForTimeout(1_300);
  expect(collectionReads.length).toBe(0);
  await expect(page.getByRole("heading", { name: "Browse every card", exact: true })).toBeVisible();

  // Mounting Collection loads it once.
  await page.getByRole("link", { name: "Collections", exact: true }).click();
  await expect.poll(() => collectionReads.length).toBe(1);

  // Completing the refresh reloads the visible collection exactly once more.
  catalogState = "succeeded";
  await expect.poll(() => collectionReads.length, { timeout: 6_000 }).toBe(2);
  await page.waitForTimeout(1_500);
  expect(collectionReads.length, "a single completion must not keep reloading").toBe(2);

  // Leaving Collection afterwards adds no further reads.
  await page.getByRole("link", { name: "Cards", exact: true }).click();
  await expect(maintenanceGear(page)).toHaveAttribute("aria-expanded", "false");
  await page.waitForTimeout(1_000);
  expect(collectionReads.length).toBe(2);
});

test("a refresh that is never observed as running still reloads the mounted collection once", async ({ page }) => {
  // Deterministic regression for the P1-11-F1 completion-tracking race: the guarded
  // start write reports running, and the very first status read after it already
  // reports success, so no running status is ever observed.
  let acceptedStart = false;
  const collectionReads: string[] = [];
  let catalogStatusReads = 0;
  // One handler routes everything: Playwright runs only the most recently
  // registered match, so separate counters and mocks would shadow each other.
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/collection") collectionReads.push(url.href);
    if (url.pathname === "/api/catalog/status") {
      catalogStatusReads += 1;
      return route.fulfill({ json: { active: null, refresh: { state: acceptedStart ? "succeeded" : "idle" } } });
    }
    if (url.pathname === "/api/catalog/refresh") {
      acceptedStart = true;
      return route.fulfill({
        status: 202,
        json: { active: null, refresh: { state: "running", startedAt: "2026-09-22T12:00:00.000Z" } },
      });
    }
    if (url.pathname === "/api/system/backup/status") return route.fulfill({ json: { backup: { state: "idle" } } });
    if (url.pathname === "/api/media/status")
      return route.fulfill({ json: { cache: { configured: true }, hydrate: { state: "idle" } } });
    return route.continue();
  });

  await page.goto("/#collection/main");
  await openMaintenanceTool(page, "Card updates");
  const section = maintenanceSection(page);
  const card = section.locator('.settings-panel[data-settings-panel="card-data"]');
  // The mounted Collection page loads once; the completion must add exactly one more.
  await expect.poll(() => collectionReads.length).toBe(1);
  expect(catalogStatusReads, "the status was read once, as idle, before the refresh").toBe(1);
  await expect(section.getByRole("button", { name: "Update now" })).toBeVisible();

  await section.getByRole("button", { name: "Update now" }).click();
  await expect.poll(() => collectionReads.length, { timeout: 6_000 }).toBe(2);
  await page.waitForTimeout(1_500);
  expect(collectionReads.length, "one completion reloads exactly once").toBe(2);
  await expect(card).toContainText("New card list checked and installed.");
});

test("an older status response cannot regress a completed refresh or duplicate the reload", async ({ page }) => {
  // Deterministic out-of-order response: the poller's first tick is held open and
  // resolves only after a later read has already reported success. A running backup
  // keeps the app-wide poller alive past the refresh so a duplicate signal would be
  // observable rather than hidden by the poller stopping.
  let releaseStaleRead: (() => void) | undefined;
  let staleReadEntered: (() => void) | undefined;
  const staleReadStarted = new Promise<void>((resolve) => {
    staleReadEntered = resolve;
  });
  let catalogStatusReads = 0;
  const collectionReads: string[] = [];
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/collection") collectionReads.push(url.href);
    if (url.pathname === "/api/catalog/status") {
      catalogStatusReads += 1;
      if (catalogStatusReads === 1) return route.fulfill({ json: { active: null, refresh: { state: "running" } } });
      if (catalogStatusReads === 2) {
        staleReadEntered?.();
        await new Promise<void>((resolve) => {
          releaseStaleRead = resolve;
        });
        return route.fulfill({ json: { active: null, refresh: { state: "running" } } });
      }
      return route.fulfill({ json: { active: null, refresh: { state: "succeeded" } } });
    }
    if (url.pathname === "/api/system/backup/status") return route.fulfill({ json: { backup: { state: "running" } } });
    if (url.pathname === "/api/media/status")
      return route.fulfill({ json: { cache: { configured: true }, hydrate: { state: "idle" } } });
    return route.continue();
  });

  await page.goto("/#collection/main");
  await openMaintenanceTool(page, "Card updates");
  const section = maintenanceSection(page);
  const card = section.locator('.settings-panel[data-settings-panel="card-data"]');
  await staleReadStarted;
  await expect.poll(() => collectionReads.length).toBe(1);
  // A later read reports success, so the completion reloads the mounted collection once.
  await expect.poll(() => collectionReads.length, { timeout: 6_000 }).toBe(2);
  await expect(card).toContainText("New card list checked and installed.");
  await expect(card.getByRole("button", { name: "Update now" })).toBeVisible();

  // Releasing the earlier response must not regress the completed state ...
  releaseStaleRead?.();
  // Two more poller intervals are the window in which a regressed tracker would
  // re-report success; the assertion below is what must not move.
  await page.waitForTimeout(2_500);
  await expect(card).toContainText("New card list checked and installed.");
  await expect(card.getByRole("button", { name: "Update now" })).toBeVisible();
  // ... and must not produce a second completion reload.
  expect(collectionReads.length, "a stale read cannot duplicate the completion signal").toBe(2);
});

test("maintenance collection image picker stays lazy and exposes no global export", async ({ page }) => {
  // The one collection picker now lives in the image-caching card. It must stay
  // unread until requested and must not bring back an app-wide export surface.
  // Previous imports leave schematic relative image URLs that the real cache rejects.
  await resetMainCollection(page);
  let overviewReads = 0;
  await page.route("**/api/collection/named/collections", async (route) => {
    overviewReads += 1;
    await route.continue();
  });
  await page.goto("/#cards");
  await openMaintenanceTool(page, "Offline pictures");
  const section = maintenanceSection(page);
  const imageCard = section.locator('.settings-panel[data-settings-panel="collection-images"]');
  const picker = imageCard.getByRole("combobox", { name: "Which binder?" });
  const cacheImages = section.getByRole("button", { name: "Save pictures" });

  await expect(section.getByRole("heading", { name: "Collection export", exact: true })).toHaveCount(0);
  await expect(section.getByRole("button", { name: /Export collection|Export CSV|Download CSV/ })).toHaveCount(0);
  await expect(page.getByRole("dialog", { name: "Export collection", exact: true })).toHaveCount(0);
  await expect(section.getByRole("combobox", { name: "CSV format" })).toHaveCount(0);
  await expect(section.locator(".collection-export-action")).toHaveCount(0);
  await expect(imageCard.locator(".collection-export-action")).toHaveCount(0);
  await expect(picker).toBeDisabled();
  await expect(picker).toHaveValue("");
  await expect(cacheImages).toBeDisabled();
  expect(overviewReads, "opening maintenance alone does not load collection targets").toBe(0);

  await imageCard.getByRole("button", { name: "Load binders" }).click();
  await expect.poll(() => overviewReads).toBe(1);
  await expect(picker).toBeEnabled();
  await expect(picker).toHaveValue("");
  await expect(cacheImages, "no collection is selected yet").toBeDisabled();
  await expect(picker.locator("option", { hasText: "Main collection" })).toHaveCount(1);
  await picker.selectOption("legacy-main");
  await expect(section.getByText("0 pictures to download.", { exact: true })).toBeVisible();
  await expect(cacheImages).toBeEnabled();
  await expect(section.getByRole("heading", { name: "Collection export", exact: true })).toHaveCount(0);
  await expect(section.getByRole("button", { name: /Export collection|Export CSV|Download CSV/ })).toHaveCount(0);
  await expect(page.getByRole("dialog", { name: "Export collection", exact: true })).toHaveCount(0);
  await expect(section.locator(".collection-export-action")).toHaveCount(0);
});
test("a real collection import stays directly exportable from the opened Main collection", async ({
  page,
}, testInfo) => {
  // The collection is a single shared inventory per database and both Playwright
  // projects share one acceptance database, so the mutating import runs once (the
  // desktop project). The direct-export coverage in named-collections.spec.ts runs
  // on both projects.
  test.skip(
    testInfo.project.name === "chromium-mobile",
    "Collection is a shared singleton; the desktop project runs the mutating import.",
  );
  await mockMetadataAbsent(page);
  const deckTitle = maintenanceFixtureTitle("export", testInfo.project.name);

  await resetMainCollection(page);
  await page.goto("/#collection");
  const importPanel = await revealCollectionImport(page);
  await expect(
    importPanel.getByRole("heading", { name: "Import into the Main collection", exact: true }),
  ).toBeVisible();
  await importPanel.getByLabel("From file").setInputFiles({
    name: `${deckTitle}.csv`,
    mimeType: "text/csv",
    buffer: Buffer.from(
      // The isolated catalog's ...001 printing is Japanese, so ...002 (English) is
      // the row this fixture can fully match without a language conflict.
      "Quantity,Scryfall ID,Finish,Language\n1,20000000-0000-4000-8000-000000000002,normal,en\n",
      "utf-8",
    ),
  });
  await continueCollectionImport(page);
  const importResponse = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" && new URL(response.url()).pathname === "/api/collection/import/apply",
  );
  await expect(importPanel.getByRole("button", { name: "Import", exact: true })).toBeEnabled();
  await importPanel.getByRole("button", { name: "Import", exact: true }).click();
  expect((await importResponse).status()).toBe(200);
  await expectCollectionImportSucceeded(page, "now active");

  // The opened legacy Main collection owns the download action; the gear does not.
  await page.goto("/#collection/main");
  const detail = page.locator(".collection-page:not(.collection-overview):visible");
  await expect(detail.locator(".collection-detail-title")).toHaveText("Your collection");
  const trigger = detail.getByRole("button", { name: "Export collection", exact: true });
  // The chooser is portaled to document.body, outside the detail's controls.
  const chooser = page.getByRole("dialog", { name: "Export collection", exact: true });
  await expect(trigger).toBeVisible();
  await expect(trigger).toBeEnabled();
  await expect(detail.getByRole("combobox", { name: "CSV format" })).toHaveCount(0);
  let downloads = 0;
  page.on("download", () => downloads++);

  // The legacy detail contract carries no scoped collection ID. Every binder
  // exports one neutral CSV (D111), so this row without ManaBox metadata still
  // downloads instead of failing.
  const legacyDetail = await page.request.get("/api/collection?offset=0&limit=1");
  expect(legacyDetail.ok()).toBeTruthy();
  expect((await legacyDetail.json()).collectionId).toBeUndefined();
  await trigger.click();
  await expect(chooser).toBeVisible();
  await expect(chooser.getByRole("button", { name: /^CSV\b/u })).toBeFocused();
  const downloadEvent = page.waitForEvent("download");
  await chooser.getByRole("button", { name: /^CSV\b/u }).click();
  const exportDownload = await downloadEvent;
  expect(downloads, "one successful export creates exactly one file").toBe(1);
  const exportedCsv = await readFile((await exportDownload.path())!, "utf8");
  expect(exportedCsv.split(/\r?\n/)[0]).toBe(
    "Name,Set code,Set name,Collector number,Foil,Rarity,Quantity,Scryfall ID,Purchase price,Condition,Language,Purchase price currency,Added,text_encoding",
  );
  await expect(trigger).toHaveAttribute("aria-busy", "false");
  await expect(trigger).toBeEnabled();

  await openMaintenance(page);
  const section = maintenanceSection(page);
  await expect(section.getByRole("heading", { name: "Collection export", exact: true })).toHaveCount(0);
  await expect(section.getByRole("button", { name: /Export collection|Export CSV|Download CSV/ })).toHaveCount(0);
  await expect(page.getByRole("dialog", { name: "Export collection", exact: true })).toHaveCount(0);
  await expect(section.locator(".collection-export-action")).toHaveCount(0);
  await closeMaintenance(page);

  // A scoped ID in the legacy alias is not a trusted Main identity, so the detail
  // fails closed instead of downloading another collection.
  const isFirstMainPage = (url: URL) =>
    url.pathname === "/api/collection" &&
    url.searchParams.get("offset") === "0" &&
    url.searchParams.get("limit") === "60";
  await page.route(isFirstMainPage, async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    body.collectionId = "00000000-0000-4000-8000-0000000000aa";
    return route.fulfill({ response, json: body });
  });
  await page.reload();
  await expect(detail.locator(".collection-notice--error")).toContainText(/scoped collection/);
  await expect(detail.getByRole("button", { name: "Export collection", exact: true })).toHaveCount(0);
});

test("maintenance follows content, keeps every action keyboard reachable, and never overflows at any viewport @mobile", async ({
  page,
}) => {
  await mockMaintenanceStatuses(page, { catalog: "idle" });
  await mockMetadataAbsent(page);
  await mockStorageUse(page);
  await page.route("**/api/media/estimate?*", (route) => {
    const query = new URL(route.request().url()).searchParams;
    if (query.has("collectionId") || query.has("kind")) return route.continue();
    return route.fulfill({ json: { missing: 1 } });
  });
  await page.route("**/api/collection/status", (route) =>
    route.fulfill({
      json: { sourceNamespace: "primary-collection", activeSnapshotId: "ff810811-fae3-4e9c-97fc-12e6505daf7d" },
    }),
  );
  await page.goto("/#cards");
  await openMaintenanceTool(page, "Offline pictures");
  const section = maintenanceSection(page);
  await expect(section).toBeVisible();
  const collectionPicker = section.getByRole("combobox", { name: "Which binder?" });
  await expect(collectionPicker).toBeDisabled();
  await section.getByRole("button", { name: "Load binders" }).click();
  await expect(collectionPicker).toBeEnabled();
  await collectionPicker.selectOption("legacy-main");

  const popover = maintenancePopover(page);
  for (const viewport of [
    { width: 1920, height: 1080 },
    { width: 1366, height: 768 },
    { width: 654, height: 510 },
    { width: 390, height: 844 },
  ]) {
    await page.setViewportSize(viewport);
    await openMaintenanceTool(page, "Offline pictures");
    await expect(section.getByText("1 picture to download.", { exact: true })).toBeVisible();
    const geometry = await page.evaluate(() => {
      const popoverElement = document.querySelector<HTMLElement>("#settings-overlay")!;
      const sectionElement = popoverElement.querySelector<HTMLElement>(".data-safety")!;
      const body = popoverElement.querySelector<HTMLElement>(".settings-content")!;
      const popoverBox = popoverElement.getBoundingClientRect();
      const sectionBox = sectionElement.getBoundingClientRect();
      return {
        tag: popoverElement.tagName,
        role: popoverElement.getAttribute("role"),
        nativeDialogOpen: document.querySelector("dialog[open]") !== null,
        bodyOverflow: getComputedStyle(document.body).overflow,
        popoverWithinViewport:
          popoverBox.left >= 0 &&
          popoverBox.right <= document.documentElement.clientWidth + 1 &&
          popoverBox.top >= 0 &&
          popoverBox.bottom <= window.innerHeight + 1,
        sectionInsidePopover: popoverBox.left <= sectionBox.left && sectionBox.right <= popoverBox.right + 1,
        bodyFitsWidth: body.scrollWidth <= body.clientWidth,
        width: popoverBox.width,
        viewportWidth: document.documentElement.clientWidth,
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
      };
    });
    expect(geometry.tag).toBe("DIALOG");
    expect(geometry.role).toBe("dialog");
    expect(geometry.nativeDialogOpen).toBe(true);
    expect(geometry.bodyOverflow).toBe("hidden");
    expect(geometry.popoverWithinViewport).toBe(true);
    expect(geometry.sectionInsidePopover).toBe(true);
    expect(geometry.bodyFitsWidth).toBe(true);
    expect(geometry.width).toBeCloseTo(geometry.viewportWidth, 0);
    expect(geometry.scrollWidth).toBeLessThanOrEqual(geometry.clientWidth);

    // The image view keeps the one real picker plus Refresh/Cache reachable in
    // order; it is the explicit prelude to the image action, not an export target.
    await collectionPicker.focus();
    await expect(collectionPicker).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(section.getByRole("button", { name: "Refresh binders" })).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(section.getByRole("button", { name: "Save pictures" })).toBeFocused();

    // Every other tool keeps its primary action reachable and focused when its
    // view opens, without the popover introducing page overflow.
    await settingsNavItem(page, "Card updates").click();
    await expect(settingsNavItem(page, "Card updates")).toBeFocused();
    await expect(popover.getByRole("button", { name: "Update now" })).toBeVisible();
    await settingsNavItem(page, "Backups").click();
    await expect(settingsNavItem(page, "Backups")).toBeFocused();
    await expect(popover.getByRole("button", { name: "Back up now" })).toBeVisible();
    await openMaintenanceTool(page, "Disk space");
    const storageDetails = popover.locator('[data-maintenance-view="storage"] details.settings-details');
    if ((await storageDetails.getAttribute("open")) === null) await storageDetails.locator("summary").click();
    const appUse = popover.getByLabel("Disk space by kind");
    await expect(appUse.getByText("Rules files", { exact: true })).toBeVisible();
    await expect(appUse.getByText("5.0 KiB", { exact: true })).toBeVisible();
    await expect(popover.getByText("Drive free space: 100.0 MiB", { exact: true })).toBeVisible();
    const accessibility = await new AxeBuilder({ page }).include("#settings-overlay").analyze();
    expect(accessibility.violations).toEqual([]);
    await openMaintenanceTool(page, "Commander rules");
    await expect(popover.locator("#commander-profile-setup")).toBeHidden();
    await popover.getByText("Troubleshooting", { exact: true }).click();
    await expect(popover.locator("#commander-profile-setup")).toBeVisible();
    await popover.getByText("Troubleshooting", { exact: true }).click();
    await expect(popover.getByRole("button", { name: "Back", exact: true })).toHaveCount(0);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth),
    ).toBe(true);
  }
});

test("a running refresh shows only the phase, counter, and elapsed time it actually measured @mobile", async ({
  page,
}) => {
  const running: MockedMaintenanceState = {
    catalog: "running",
    startedAt: new Date(Date.now() - 12_000).toISOString(),
    progress: measuredProgress("downloading", { completed: 40 * MIB, total: 100 * MIB, unit: "bytes" }),
  };
  await mockMaintenanceStatuses(page, () => running);
  await page.goto("/#cards");
  await openMaintenanceTool(page, "Card updates");
  const section = maintenanceSection(page);
  const card = section.locator('.settings-panel[data-settings-panel="card-data"]');
  const bar = card.getByRole("progressbar");
  const cancel = card.getByRole("button", { name: "Cancel update" });

  // A real total produces a determinate bar whose value is exactly the measured pair.
  await expect(bar).toHaveAttribute("value", String(40 * MIB));
  await expect(bar).toHaveAttribute("max", String(100 * MIB));
  await expect(card.locator(".refresh-progress-phase")).toHaveText("Downloading the latest catalog");
  await expect(card.locator(".refresh-progress-detail")).toContainText("Downloaded 40.0 MiB of 100.0 MiB");
  await expect(card.locator(".refresh-progress-detail")).toContainText(/running for \d+s/);
  // Progress and Cancel stay together in the same row, which stacks at narrow widths.
  await expect(cancel).toBeVisible();
  const above = await page.evaluate(() => {
    const block = document.querySelector(".refresh-progress")!;
    const button = [...document.querySelectorAll("button")].find(
      (candidate) => candidate.textContent?.trim() === "Cancel update",
    )!;
    const order = block.compareDocumentPosition(button);
    return {
      inDocumentOrder: (order & Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
      blockBottom: block.getBoundingClientRect().bottom,
      buttonTop: button.getBoundingClientRect().top,
      blockRight: block.getBoundingClientRect().right,
      buttonLeft: button.getBoundingClientRect().left,
    };
  });
  expect(above.inDocumentOrder).toBe(true);
  expect(above.blockBottom <= above.buttonTop + 1 || above.blockRight <= above.buttonLeft + 1).toBe(true);

  // A count without an authoritative total is indeterminate rather than a fraction.
  running.progress = measuredProgress("staging", { completed: 1_200, unit: "records" });
  await expect(card.locator(".refresh-progress-phase")).toHaveText("Reading the new cards", {
    timeout: 5_000,
  });
  await expect(bar).not.toHaveAttribute("value", /.+/);
  await expect(bar).not.toHaveAttribute("max", /.+/);
  await expect(card.locator(".refresh-progress-detail")).toContainText("1,200 records processed");

  // A running step prefixes the detail, and a records total is a real card fraction.
  running.progress = measuredProgress(
    "rebuilding",
    { completed: 410_000, total: 540_000, unit: "records" },
    { current: 3, total: 7 },
  );
  await expect(card.locator(".refresh-progress-phase")).toHaveText("Building a second copy to check the first");
  await expect(card.locator(".refresh-progress-detail")).toContainText("Step 3 of 7");
  await expect(card.locator(".refresh-progress-detail")).toContainText("410,000 of 540,000 cards");
  await expect(bar).toHaveAttribute("value", "410000");
  await expect(bar).toHaveAttribute("max", "540000");

  // A phase with nothing countable keeps the phase and the elapsed time only.
  running.progress = measuredProgress("archiving");
  await expect(card.locator(".refresh-progress-phase")).toHaveText("Archiving the downloaded catalog");
  await expect(card.locator(".refresh-progress-detail")).toHaveText(/^running for \d+s$/);

  // No percentage, weight, or remaining-time claim is ever rendered.
  await expect(card).not.toContainText("%");
  await expect(card).not.toContainText(/\b(eta|estimate|remaining)\b/i);

  // The block fits without introducing horizontal overflow at the small viewports.
  running.progress = measuredProgress("downloading", { completed: 40 * MIB, total: 100 * MIB, unit: "bytes" });
  await expect(card.locator(".refresh-progress-detail")).toContainText("Downloaded 40.0 MiB of 100.0 MiB");
  for (const viewport of [
    { width: 654, height: 510 },
    { width: 390, height: 844 },
  ]) {
    await page.setViewportSize(viewport);
    await expect(card.locator(".refresh-progress")).toBeVisible();
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth),
    ).toBe(true);
  }
  await page.setViewportSize({ width: 1280, height: 720 });

  // A terminal state hides the block entirely, even when the payload still carries
  // a stale progress record, and the cancel affordance is replaced by the start
  // action. (A terminal state also stops the poller, so this is asserted last.)
  running.catalog = "succeeded";
  await expect(card.getByRole("progressbar")).toHaveCount(0, { timeout: 5_000 });
  await expect(card.locator(".refresh-progress")).toHaveCount(0);
  await expect(card).toContainText("New card list checked and installed.");
  await expect(card.getByRole("button", { name: "Update now" })).toBeVisible();
});

test("card database verification shows live measured progress and its final result @mobile", async ({ page }) => {
  // Fixture-only: the status route is answered by the test, so no real Scryfall
  // data or network is touched and no verification job starts.
  let verification: {
    state: string;
    completedAt: string | null;
    progress?: { phase: string; counter: { completed: number; total?: number; unit: string } };
    error?: string;
  } = { state: "running", completedAt: null };
  await mockMaintenanceStatuses(page, { catalog: "idle" });
  await page.route("**/api/catalog/verification", (route) =>
    route.request().method() === "POST"
      ? route.fulfill({ status: 409, json: { error: "The fixture never starts verification." } })
      : route.fulfill({ json: verification }),
  );
  await page.goto("/#cards");
  await openMaintenanceTool(page, "Card updates");
  const section = maintenanceSection(page);
  const panel = section.locator('.settings-panel[data-settings-panel="card-data"]');
  const card = section.locator(".settings-row").filter({ has: page.locator("#catalog-verification-heading") });
  const details = section.locator('[data-maintenance-view="card-data"] details.settings-details');
  const detailsSummary = details.locator("summary");
  await detailsSummary.click();
  await expect(details).toHaveAttribute("open");
  const phase = card.locator(".refresh-progress-phase");
  const bar = card.getByRole("progressbar");

  // Unknown progress says Working and never shows an invented fraction.
  await expect(phase).toHaveText("Working…", { timeout: 5_000 });
  await expect(phase).toHaveAttribute("role", "status");
  await expect(bar).not.toHaveAttribute("value", /.+/);
  await expect(bar).toHaveAttribute("aria-label", "Card database check: Working…");

  // Hashing measured its real byte total, so the bar is determinate.
  verification = {
    state: "running",
    completedAt: null,
    progress: { phase: "hashing", counter: { completed: 40 * MIB, total: 100 * MIB, unit: "bytes" } },
  };
  await expect(card.locator(".refresh-progress-detail")).toContainText("Checked 40.0 MiB of 100.0 MiB", {
    timeout: 5_000,
  });
  await expect(phase).toHaveText("Checking the new catalog");
  await expect(bar).toHaveAttribute("value", String(40 * MIB));
  await expect(bar).toHaveAttribute("max", String(100 * MIB));

  // Table reconciliation counts records but has no authoritative total.
  verification = {
    state: "running",
    completedAt: null,
    progress: { phase: "checking", counter: { completed: 1_200, unit: "records" } },
  };
  await expect(card.locator(".refresh-progress-detail")).toContainText("1,200 records checked", { timeout: 5_000 });
  await expect(bar).not.toHaveAttribute("value", /.+/);
  await expect(card).not.toContainText("%");

  // The terminal failure states its reason, drops the measurement, shows the
  // problem in the panel and opens Details so it is not hidden.
  await detailsSummary.click();
  await expect(details).not.toHaveAttribute("open");
  verification = { state: "failed", completedAt: null, error: "Catalog hash mismatch" };
  await expect(card.locator('[role="status"]').first()).toHaveText(
    "The check failed: Catalog hash mismatch. The app stopped using this card database. Restore a backup or rebuild it.",
    { timeout: 5_000 },
  );
  await expect(card.locator(".refresh-progress")).toHaveCount(0);
  await expect(card.getByRole("button", { name: "Check the database again" })).toBeDisabled();
  await expect(
    panel.getByText("The card database check found a problem. See Details below.", { exact: true }),
  ).toBeVisible();
  expect(await details.evaluate((element) => (element as HTMLDetailsElement).open)).toBe(true);

  // The final verified result replaces the progress block.
  verification = { state: "verified", completedAt: "2026-12-01T12:00:00.000Z" };
  await expect(card.locator('[role="status"]').first()).toHaveText("The card database is not damaged.", {
    timeout: 5_000,
  });
  await expect(card.locator("text=Last checked:")).toBeVisible();
  await expect(card.getByRole("progressbar")).toHaveCount(0);
  await closeMaintenance(page);
});

test("a real refresh reports measured progress and can be cancelled", async ({ page }, testInfo) => {
  // The acceptance service keeps one refresh state for the whole process and both
  // projects share it, so the real job runs once (the desktop project). The
  // mocked test above covers the same rendering on both projects.
  test.skip(
    testInfo.project.name === "chromium-mobile",
    "One system-wide refresh state per acceptance server; the desktop project runs it.",
  );
  await page.goto("/#cards");
  await openMaintenanceTool(page, "Card updates");
  const section = maintenanceSection(page);
  const card = section.locator('.settings-panel[data-settings-panel="card-data"]');
  await expect(card.getByRole("button", { name: "Update now" })).toBeVisible();
  const before = await page.evaluate(
    async () => (await (await fetch("/api/catalog/status")).json()).active.snapshotId as string,
  );

  const readStatus = () =>
    page.evaluate(async () => {
      const body = await (await fetch("/api/catalog/status")).json();
      return body.refresh as {
        state: string;
        progress?: { phase: string; counter?: { completed: number; total?: number; unit: string } };
      };
    });

  await card.getByRole("button", { name: "Update now" }).click();
  // The service publishes every measured phase from the running job through the
  // worker protocol and the loopback status route.
  await expect.poll(async () => (await readStatus()).state, { timeout: 8_000 }).toBe("running");
  // Sample the real status route while the refresh runs: multiple phases and an
  // advancing byte counter come from the running job, not from a mock.
  const samples = await page.evaluate(async () => {
    const observed: Array<{ phase: string; completed: number | null }> = [];
    const deadline = performance.now() + 1_600;
    while (performance.now() < deadline) {
      const body = (await (await fetch("/api/catalog/status")).json()) as {
        refresh?: { progress?: { phase?: string; counter?: { completed?: number } } };
      };
      const progress = body.refresh?.progress;
      if (typeof progress?.phase === "string") {
        observed.push({ phase: progress.phase, completed: progress.counter?.completed ?? null });
      }
      await new Promise((resolve) => setTimeout(resolve, 120));
    }
    return observed;
  });
  expect(samples.length).toBeGreaterThan(0);
  const knownPhases = ["discovering", "downloading", "archiving", "staging", "validating", "activating"];
  for (const sample of samples) expect(knownPhases).toContain(sample.phase);
  expect(new Set(samples.map((sample) => sample.phase)).size, "the refresh moves through named phases").toBeGreaterThan(
    1,
  );
  const byteValues = samples.filter((sample) => sample.completed !== null).map((sample) => sample.completed as number);
  expect(new Set(byteValues).size, "the measured byte counter advances").toBeGreaterThan(1);
  for (let index = 1; index < byteValues.length; index += 1) {
    expect(byteValues[index]).toBeGreaterThanOrEqual(byteValues[index - 1]!);
  }

  // The browser renders the measured value while the job runs, and the service
  // stays responsive to its own health route.
  await expect(card.getByRole("progressbar")).toHaveCount(1, { timeout: 5_000 });
  await expect(card.locator(".refresh-progress-phase")).not.toBeEmpty();
  await expect(card.getByRole("button", { name: "Cancel update" })).toBeVisible();
  const health = await page.evaluate(async () => {
    const started = performance.now();
    const response = await fetch("/api/health");
    return { ok: response.ok, milliseconds: performance.now() - started };
  });
  expect(health.ok).toBe(true);
  expect(health.milliseconds).toBeLessThan(2_000);

  // A tab change while the refresh runs keeps the one app-wide controller and the
  // one progress block: no second job, no duplicate indicator. The popover
  // closes before background navigation and reopens on the new route.
  await closeMaintenance(page);
  await page.getByRole("link", { name: "Collections", exact: true }).click();
  await expect(page.locator(".data-safety")).toHaveCount(1);
  await openMaintenanceTool(page, "Card updates");
  await expect(page.locator(".refresh-progress")).toHaveCount(1);
  await closeMaintenance(page);
  await page.getByRole("link", { name: "Cards", exact: true }).click();
  await openMaintenanceTool(page, "Card updates");
  await expect(card.getByRole("progressbar")).toHaveCount(1);
  await expect(card.getByRole("button", { name: "Cancel update" })).toBeVisible();

  await card.getByRole("button", { name: "Cancel update" }).click();
  await expect.poll(async () => (await readStatus()).state, { timeout: 8_000 }).toBe("cancelled");
  const cancelled = await readStatus();
  // The terminal state drops the measurement instead of freezing a stale one.
  expect(cancelled.progress).toBeUndefined();
  await expect(card).toContainText("Update cancelled. Your previous card list is still in use.", {
    timeout: 5_000,
  });
  await expect(card.getByRole("progressbar")).toHaveCount(0);
  // Progress never became durable truth: the same catalog is still active.
  const after = await page.evaluate(
    async () => (await (await fetch("/api/catalog/status")).json()).active.snapshotId as string,
  );
  expect(after).toBe(before);
});

test("maintenance statuses are announced and a failed start is reported without running a real job", async ({
  page,
}) => {
  await mockMaintenanceStatuses(page, { catalog: "failed" });
  // Intercept the guarded write: the request is answered by the test, so no real
  // refresh, backup, or image hydration ever reaches the service.
  let intercepted = 0;
  await page.route("**/api/catalog/refresh", (route) => {
    intercepted += 1;
    return route.fulfill({ status: 409, json: { error: "A catalog refresh is already running." } });
  });
  await page.goto("/#cards");
  await openMaintenanceTool(page, "Card updates");
  const section = maintenanceSection(page);

  // A terminal failure state is announced inside the catalog card.
  const catalogCard = section.locator('.settings-panel[data-settings-panel="card-data"]');
  const updateRow = catalogCard.locator(".settings-row").filter({ has: page.locator("#card-updates-heading") });
  await expect(updateRow.locator(".safety-error")).toContainText("Update failed");
  await expect(updateRow.getByText("Your previous card list is still in use.")).toBeVisible();

  // The operation message is a live status region.
  await section.getByRole("button", { name: "Update now" }).click();
  const message = section.locator(".maintenance-message[role=status]");
  await expect(message).toBeVisible();
  await expect(message).toHaveText("A catalog refresh is already running.");
  expect(intercepted).toBe(1);

  // The service itself is untouched: its status still reports the mocked failure,
  // and no refresh was started through the real endpoint.
  const stillIdle = await page.evaluate(
    async () => (await (await fetch("/api/catalog/status")).json()).refresh.state as string,
  );
  expect(stillIdle).not.toBe("running");
});

test("Offline pictures estimates the chosen cards before a guarded start", async ({ page }) => {
  await mockMaintenanceStatuses(page, { catalog: "idle" });
  await page.route("**/api/sets/search?*", (route) =>
    route.fulfill({ json: { matches: [{ setName: "Fixture Set", setCode: "tst" }] } }),
  );
  await page.route("**/api/media/estimate?*", (route) => {
    const query = new URL(route.request().url()).searchParams;
    const kind = query.get("kind");
    const json =
      kind === "decks"
        ? { missing: 0 }
        : kind === "precons"
          ? { missing: 12 }
          : query.get("setCode") === "tst"
            ? { missing: 4, estimatedBytes: 2048 }
            : { missing: 1 };
    return route.fulfill({ json });
  });
  const starts: unknown[] = [];
  await page.route("**/api/media/hydrate/collection", (route) => {
    expect(route.request().headers()["x-mtg-tool-write-token"]).toBeTruthy();
    starts.push(route.request().postDataJSON());
    return route.fulfill({ status: 202, json: { cache: { configured: true }, hydrate: { state: "running" } } });
  });
  await page.goto("/#cards");
  await openMaintenanceTool(page, "Offline pictures");
  const section = maintenanceSection(page);
  const choice = section.getByRole("combobox", { name: "Which pictures?" });
  await expect(choice).toHaveValue("binder");
  await choice.selectOption({ label: "My decks" });
  await expect(section.getByText("0 pictures to download.", { exact: true })).toBeVisible();
  await choice.selectOption({ label: "All precons" });
  await expect(section.getByText("12 pictures to download.", { exact: true })).toBeVisible();
  await choice.selectOption({ label: "One set" });
  const save = section.getByRole("button", { name: "Save pictures" });
  await expect(save).toBeDisabled();
  await section.getByRole("searchbox", { name: "Set name or code" }).fill("Fixture");
  await section.getByRole("combobox", { name: "Which set?" }).selectOption("tst");
  await expect(section.getByText("4 pictures to download (about 2.0 KiB).", { exact: true })).toBeVisible();
  expect(starts).toEqual([]);
  await save.press("Enter");
  await expect.poll(() => starts).toEqual([{ kind: "set", setCode: "tst" }]);
});
