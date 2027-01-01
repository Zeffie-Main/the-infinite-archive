import { expect, type Page, test } from "@playwright/test";
import { settingsNavItem, openMaintenanceTool } from "./maintenance-helpers.js";

async function openRulesData(page: Page) {
  const settings = await openMaintenanceTool(page, "Commander rules");
  const troubleshooting = settings.locator("details").filter({ hasText: "Troubleshooting" }).first();
  if ((await troubleshooting.getAttribute("open")) === null) await troubleshooting.locator("summary").first().click();
}
const active = {
  snapshotId: "70000000-0000-4000-8000-000000000001",
  provider: "scryfall",
  feed: "oracle_cards",
  providerUpdatedAt: "2026-10-01T00:00:00Z",
  retrievedAt: "2026-10-01T01:00:00Z",
  contentSha256: "ab".repeat(32),
  sourceSchema: "scryfall-oracle-cards-commander-v1",
  schemaVersion: 1,
  factCount: 8,
};

test("rules-data completion keeps the mounted deck without validation writes", async ({ page }, info) => {
  const health = await (await page.request.get("/api/health")).json();
  const created = await page.request.post("/api/decks", {
    headers: { Origin: "http://127.0.0.1:4311", "x-mtg-tool-write-token": health.writeToken },
    data: { title: `rules-refresh-${info.project.name}-${Date.now()}` },
  });
  expect(created.ok()).toBe(true);
  const document = (await created.json()).document;
  let started = false;
  let starts = 0;
  const reads: string[] = [];
  const snapshots: string[] = [];
  const writes: string[] = [];
  await page.route("**/api/**", (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path.endsWith("/validation")) reads.push(request.url());
    if (path === "/api/decks/validation-snapshot") snapshots.push(request.url());
    if (request.method() === "POST" && path.startsWith("/api/decks")) writes.push(path);
    if (path === "/api/rules-data/status")
      return route.fulfill({
        json: {
          supported: true,
          active: started ? active : null,
          refresh: { state: started ? "succeeded" : "idle" },
        },
      });
    if (path === "/api/rules-data/refresh") {
      started = true;
      starts++;
      expect(request.headers()["x-mtg-tool-write-token"]).toBe(health.writeToken);
      return route.fulfill({
        status: 202,
        json: {
          supported: true,
          active: null,
          refresh: { state: "running", startedAt: "2026-10-03T12:00:00Z" },
        },
      });
    }
    return route.continue();
  });
  await page.goto(`/#decks/${document.deckId}`);
  await openRulesData(page);
  const summary = page.locator(".deck-validation-summary");
  await expect(summary).toBeVisible();
  expect(reads).toHaveLength(0);
  const version = await summary.getAttribute("data-version-id");
  const card = page.locator('[data-settings-row="rules-data"]');
  const button = card.getByRole("button", { name: "Refresh rules data", exact: true });
  await expect(button).toBeEnabled();
  await button.focus();
  await page.keyboard.press("Enter");
  await expect(card).toContainText("New rules data verified and activated.");
  await page.waitForTimeout(1_500);
  expect(reads).toHaveLength(0);
  expect(snapshots).toHaveLength(2);
  await expect(summary).toHaveAttribute("data-version-id", version!);
  expect(starts).toBe(1);
  expect(writes.filter((path) => !path.endsWith("/bracket/refresh"))).toEqual([]);
  await page.screenshot({ path: info.outputPath("rules-data-deck-completion.png") });
});

test("rules-data progress, cancellation and failed starts retain last-good provenance @mobile", async ({ page }) => {
  let state = "running";
  let error = "";
  await page.route("**/api/rules-data/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/cancel")) {
      state = "cancelled";
      return route.fulfill({ status: 202, json: { refresh: { state: "cancelled" } } });
    }
    if (path.endsWith("/refresh"))
      return route.fulfill({ status: 409, json: { error: "Reviewed rules source is unavailable." } });
    return route.fulfill({
      json: {
        supported: true,
        active,
        refresh: {
          state,
          ...(error ? { error } : {}),
          ...(state === "running"
            ? {
                startedAt: "2026-10-03T12:00:00Z",
                progress: {
                  phase: "staging",
                  phaseStartedAt: "2026-10-03T12:00:00Z",
                  lastProgressAt: "2026-10-03T12:00:01Z",
                  counter: { completed: 1200, unit: "records" },
                },
              }
            : {}),
        },
      },
    });
  });
  await page.goto("/#cards");
  await openRulesData(page);
  const card = page.locator('[data-settings-row="rules-data"]');
  await expect(card.getByRole("progressbar", { name: "Rules-data refresh" })).toBeVisible();
  await expect(card).toContainText("1,200 records processed");
  // A manual rules-data refresh now derives and installs changed Commander lists.
  await expect(card).toContainText("A changed banned or Game Changers list installs a new dated Commander rules set");
  // The writer lock is still app-wide: each other tool disables its write action
  // when opened while this rules refresh runs.
  await openMaintenanceTool(page, "Card updates");
  await expect(page.getByRole("button", { name: "Update now" })).toBeDisabled();
  await settingsNavItem(page, "Backups").click();
  await expect(page.getByRole("button", { name: "Back up now" })).toBeDisabled();
  await settingsNavItem(page, "Commander rules").click();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(settingsNavItem(page, "Commander rules")).toBeFocused();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(
    true,
  );
  const cancel = card.getByRole("button", { name: "Cancel rules-data refresh" });
  const cancellation = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return url.pathname === "/api/rules-data/refresh/cancel" && response.request().method() === "POST";
  });
  // Press on the resolved button: a status re-render between focus() and a page-level key press could drop the key.
  await cancel.press("Enter");
  expect((await cancellation).status()).toBe(202);
  // The card first reloads every maintenance status, so the terminal rules state
  // can trail the acknowledged cancellation while unrelated reads finish.
  await expect(card).toContainText("Refresh cancelled. Saved facts remain active.", { timeout: 15_000 });
  await expect(card.getByRole("progressbar")).toHaveCount(0);
  await expect(card).toContainText("Last successful facts:");
  state = "failed";
  error = "Offline source failure";
  await page.reload();
  await openRulesData(page);
  await expect(card).toContainText("Refresh failed: Offline source failure. Saved facts remain active.");
  await card.getByRole("button", { name: "Refresh rules data", exact: true }).click();
  await expect(page.locator(".maintenance-message[role=status]")).toHaveText("Reviewed rules source is unavailable.");
  await expect(card).toContainText("Last successful facts:");
});

test("unsupported or malformed rules status never enables refresh", async ({ page }) => {
  for (const [path, field] of [
    ["health", "catalogAvailability"],
    ["catalog/status", "availability"],
  ] as const) {
    await page.route(`**/api/${path}`, async (route) => {
      const response = await route.fetch();
      await route.fulfill({ response, json: { ...(await response.json()), [field]: "healthy" } });
    });
  }
  let malformed = false;
  await page.route("**/api/rules-data/status", (route) =>
    route.fulfill({
      json: malformed
        ? { supported: true, active: { ...active, factCount: 0 }, refresh: { state: "idle" } }
        : { supported: false, active, refresh: { state: "idle" } },
    }),
  );
  await page.goto("/#cards");
  await openRulesData(page);
  const card = page.locator('[data-settings-row="rules-data"]');
  await expect(card).toContainText("Compatible local storage and a configured rules-data source are required.");
  await expect(card.getByRole("button", { name: "Refresh rules data", exact: true })).toBeDisabled();
  malformed = true;
  await page.reload();
  await openRulesData(page);
  await expect(page.locator(".maintenance-message[role=status]")).toHaveText(
    "Could not read rules data status. It is unknown.",
  );
  await expect(card.getByRole("button", { name: "Refresh rules data", exact: true })).toBeDisabled();
  await page.unrouteAll({ behavior: "wait" });
});

test("offline maintenance retains saved facts and disables both refresh actions", async ({ page, context }) => {
  await page.route("**/api/rules-data/status", (route) =>
    route.fulfill({
      json: { supported: true, active, refresh: { state: "idle" } },
    }),
  );
  await page.goto("/#cards");
  await openRulesData(page);
  const card = page.locator('[data-settings-row="rules-data"]');
  await expect(card.getByRole("button", { name: "Refresh rules data", exact: true })).toBeEnabled();
  await context.setOffline(true);
  await expect(card.getByRole("button", { name: "Refresh rules data", exact: true })).toBeDisabled();
  // Catalog refresh is disabled by the same offline state when its view is open.
  await openMaintenanceTool(page, "Card updates");
  await expect(page.getByRole("button", { name: "Update now" })).toBeDisabled();
  await openRulesData(page);
  await expect(card).toContainText("Last successful facts:");
  await context.setOffline(false);
  await expect(card.getByRole("button", { name: "Refresh rules data", exact: true })).toBeEnabled();
});
