import { expect, type Page, test } from "@playwright/test";
import { openMaintenanceTool } from "./maintenance-helpers.js";

// NOTE: these tests exercise the real app UI against mocked wire responses for
// /api/commander-profile/*. They are deterministic UI/contract tests, not proof
// of the server-side privacy or offline guard rails — an independent agent owns
// the real-HTTP fixture for the loopback API. They must never create private
// data writes; only mocked responses are used.

const CANDIDATE = {
  profileId: "commander-rules-2026-10",
  effectiveDate: "2026-10-01",
  artifactSha256: "a".repeat(64),
  sources: ["commander-format-page", "rules-index", "comprehensive-rules", "banned-restricted-list"].map((kind) => ({
    kind,
    url: `https://example.test/commander/${kind}`,
    retrievedAt: "2026-10-02T03:00:00Z",
    declaredEffectiveDate: "2026-10-01",
    contentSha256: "b".repeat(64),
  })),
  bannedCardCount: 42,
  conditionalRestrictionCount: 3,
};

const INSTALLED = {
  ...CANDIDATE,
  catalogSourceSnapshotId: "11111111-1111-4111-8111-111111111111",
  factsSourceSnapshotId: "22222222-2222-4222-8222-222222222222",
  installedAt: "2026-10-03T12:00:00Z",
};

function profileCard(page: Page) {
  return page.locator("#commander-profile-setup");
}

async function gotoMaintenance(page: Page) {
  await page.goto("/");
  const settings = await openMaintenanceTool(page, "Commander rules");
  await expect(settings.getByText("What the deck check uses. Updated with your cards.")).toBeVisible();
  await expect(profileCard(page)).toBeHidden();
  await settings.getByText("Troubleshooting", { exact: true }).click();
  await expect(profileCard(page)).toBeVisible();
  await expect(profileCard(page).getByRole("heading", { name: "Commander rules profile" })).toBeVisible();
}

test("malformed status payload surfaces the shared parse error and a recheck", async ({ page }) => {
  await page.route("**/api/commander-profile/status", (route) => route.fulfill({ json: { state: "bogus" } }));
  await gotoMaintenance(page);
  const setup = profileCard(page);
  await expect(setup.getByRole("alert")).toContainText("The local service returned an unexpected response");
  await expect(page.locator("#settings-overlay").getByRole("button", { name: "Try again" })).toBeVisible();
});

test("unavailable storage is reported without offering an install", async ({ page }) => {
  await page.route("**/api/commander-profile/status", (route) =>
    route.fulfill({
      json: {
        state: "unavailable",
        reason: "profile-storage-unavailable",
        active: null,
        candidate: null,
        setup: { state: "unavailable", reason: "Local storage for Commander profiles is not configured." },
      },
    }),
  );
  await gotoMaintenance(page);
  const setup = profileCard(page);
  await expect(setup).toContainText("Commander profile storage is unavailable");
  await expect(setup.getByRole("button", { name: /Install/ })).toHaveCount(0);
  await expect(setup.getByRole("button", { name: "Review candidate profile" })).toHaveCount(0);
});

test("an installed profile renders provenance with no install button and no candidate review", async ({ page }) => {
  await page.route("**/api/commander-profile/status", (route) =>
    route.fulfill({
      json: { state: "available", active: INSTALLED, candidate: CANDIDATE, setup: { state: "ready" } },
    }),
  );
  await gotoMaintenance(page);
  const setup = profileCard(page);
  await expect(setup).toContainText(INSTALLED.profileId);
  await expect(setup).toContainText(INSTALLED.factsSourceSnapshotId);
  await expect(setup.getByRole("button", { name: /Install/ })).toHaveCount(0);
  await expect(setup.getByRole("button", { name: "Review candidate profile" })).toHaveCount(0);
  await expect(setup).toContainText("This dated profile follows the installed card data.");
});

test("profile status refreshes for startup credentials and does not poll while idle", async ({ page }) => {
  const health = await (await page.request.get("/api/health")).json();
  let releaseHealth!: () => void;
  const firstProfileRead = new Promise<void>((resolve) => {
    releaseHealth = resolve;
  });
  // Make the credential transition explicit rather than racing real startup.
  await page.route("**/api/health", async (route) => {
    await firstProfileRead;
    return route.fulfill({ json: health });
  });
  await page.route("**/api/rules-data/status", (route) =>
    route.fulfill({ json: { supported: true, active: null, refresh: { state: "idle" } } }),
  );
  let reads = 0;
  await page.route("**/api/commander-profile/status", (route) => {
    reads += 1;
    releaseHealth();
    return route.fulfill({
      json: { state: "available", active: null, candidate: CANDIDATE, setup: { state: "ready" } },
    });
  });
  await gotoMaintenance(page);
  await expect.poll(() => reads).toBe(4);
  await page.waitForTimeout(1_500);
  expect(
    reads,
    "Home's card data dates, initial card status, the credential transition, and the maintenance head read, without idle polling",
  ).toBe(4);
});

test("the status card stays keyboard reachable and fits the retained popover at small viewports @mobile", async ({
  page,
}, testInfo) => {
  const activation = {
    outcome: "applied",
    reason: null,
    lastCheckedAt: "2026-10-04T12:00:00Z",
    pending: null,
    advanceAvailable: false,
  };
  await page.route("**/api/commander-profile/status", (route) =>
    route.fulfill({
      json: {
        state: "available",
        active: INSTALLED,
        candidate: CANDIDATE,
        setup: { state: "unavailable", reason: "profile-already-installed" },
        activation,
      },
    }),
  );
  let checks = 0;
  await page.route("**/api/commander-profile/check", (route) => {
    checks += 1;
    return route.fulfill({
      json: { state: "checked", outcome: "no-op", reason: null, lastCheckedAt: "2026-10-04T12:05:00Z", pending: null },
    });
  });
  await gotoMaintenance(page);
  const check = page.locator("#settings-overlay").getByRole("button", { name: "Check now" });
  await check.focus();
  await expect(check).toBeFocused();
  await page.keyboard.press("Enter");
  await expect.poll(() => checks).toBe(1);

  await page.screenshot({ path: testInfo.outputPath("commander-profile-status.png") });

  for (const viewport of [
    { width: 1280, height: 720 },
    { width: 390, height: 844 },
  ]) {
    await page.setViewportSize(viewport);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth),
    ).toBe(true);
  }

  const position = await page.evaluate(() => {
    const popover = document.querySelector<HTMLElement>("#settings-overlay");
    const section = popover?.querySelector(".data-safety");
    const box = popover?.getBoundingClientRect();
    const body = popover?.querySelector<HTMLElement>(".settings-content");
    return {
      tag: popover?.tagName ?? null,
      role: popover?.getAttribute("role") ?? null,
      nativeDialogOpen: document.querySelector("dialog[open]") !== null,
      sectionInside: Boolean(section),
      bodyOverflow: getComputedStyle(document.body).overflow,
      popoverWithinViewport:
        Boolean(box) &&
        box!.left >= 0 &&
        box!.right <= document.documentElement.clientWidth + 1 &&
        box!.top >= 0 &&
        box!.bottom <= window.innerHeight + 1,
      bodyFitsWidth: Boolean(body) && body!.scrollWidth <= body!.clientWidth,
      cardWithinViewportWidth: (() => {
        const card = (document.querySelector("#commander-profile-setup") as HTMLElement).getBoundingClientRect();
        return card.width <= window.innerWidth + 1;
      })(),
    };
  });
  expect(position.tag).toBe("DIALOG");
  expect(position.role).toBe("dialog");
  expect(position.nativeDialogOpen).toBe(true);
  expect(position.sectionInside).toBe(true);
  expect(position.bodyOverflow).toBe("hidden");
  expect(position.popoverWithinViewport).toBe(true);
  expect(position.bodyFitsWidth).toBe(true);
  expect(position.cardWithinViewportWidth).toBe(true);
});

test("an installed Scryfall-derived profile labels the date as Scryfall card data", async ({ page }) => {
  const scryfallInstalled = {
    ...INSTALLED,
    sources: [
      {
        kind: "scryfall-oracle-cards",
        url: "https://api.scryfall.com/bulk-data",
        retrievedAt: "2026-10-02T03:00:00Z",
        declaredEffectiveDate: "2026-10-01",
        contentSha256: "b".repeat(64),
      },
    ],
  };
  await page.route("**/api/commander-profile/status", (route) =>
    route.fulfill({
      json: {
        state: "available",
        active: scryfallInstalled,
        candidate: CANDIDATE,
        setup: { state: "unavailable", reason: "profile-already-installed" },
        activation: {
          outcome: "applied",
          reason: null,
          lastCheckedAt: "2026-10-04T12:00:00Z",
          pending: null,
          advanceAvailable: false,
        },
      },
    }),
  );
  await gotoMaintenance(page);
  const setup = profileCard(page);
  await expect(setup).toContainText("per Scryfall card data of 2026-10-01");
  await expect(setup).toContainText("Scryfall data date");
});

test("status shows the dated active source, the last check and posts one guarded Check now", async ({ page }) => {
  const activation = {
    outcome: "applied",
    reason: null,
    lastCheckedAt: "2026-10-04T12:00:00Z",
    pending: null,
    advanceAvailable: false,
  };
  await page.route("**/api/commander-profile/status", (route) =>
    route.fulfill({
      json: {
        state: "available",
        active: INSTALLED,
        candidate: CANDIDATE,
        setup: { state: "unavailable", reason: "profile-already-installed" },
        activation,
      },
    }),
  );
  let checks = 0;
  let checkBody: unknown = null;
  let checkToken: string | null = null;
  await page.route("**/api/commander-profile/check", (route) => {
    checks += 1;
    checkBody = route.request().postDataJSON();
    checkToken = route.request().headers()["x-mtg-tool-write-token"] ?? null;
    return route.fulfill({
      json: { state: "checked", outcome: "no-op", reason: null, lastCheckedAt: "2026-10-04T12:05:00Z", pending: null },
    });
  });
  await gotoMaintenance(page);
  const setup = profileCard(page);
  await expect(setup).toContainText("Active rules dated 2026-10-01");
  await expect(setup).toContainText("commander-format-page");
  const activationStatus = setup.locator(".commander-profile-activation [role=status]");
  await expect(activationStatus).toContainText("checked and installed");
  await expect(setup).toContainText("Last checked");
  const sourceStatus = setup.locator('[data-source-status="commander-profile"]');
  await expect(sourceStatus).toHaveAttribute("data-source-freshness", "stale");
  await expect(sourceStatus).toContainText(
    "from commander-format-page, rules-index, comprehensive-rules, banned-restricted-list",
  );
  await expect(sourceStatus).toContainText("Next: Check now when convenient.");

  const check = page.locator("#settings-overlay").getByRole("button", { name: "Check now" });
  await expect(check).toBeEnabled();
  await check.click();
  await expect.poll(() => checks).toBe(1);
  expect(checkBody).toEqual({});
  expect(checkToken, "the guarded check carries the write token").toMatch(/\S+/);
});

test("a future dated candidate shows as pending and offers only the automatic controls", async ({ page }) => {
  await page.route("**/api/commander-profile/status", (route) =>
    route.fulfill({
      json: {
        state: "available",
        active: null,
        candidate: CANDIDATE,
        setup: { state: "ready" },
        activation: {
          outcome: "pending",
          reason: null,
          lastCheckedAt: "2026-10-04T12:00:00Z",
          pending: { profileId: "commander-rules-2027-01", effectiveDate: "2027-01-01" },
          advanceAvailable: false,
        },
      },
    }),
  );
  await gotoMaintenance(page);
  const setup = profileCard(page);
  await expect(setup.locator(".commander-profile-activation [role=status]")).toContainText(
    "Next dated rules: 2027-01-01",
  );
  await expect(setup.getByRole("button", { name: "Review candidate profile" })).toHaveCount(0);
  await expect(setup.getByRole("button", { name: /Install/ })).toHaveCount(0);
  await expect(page.locator("#settings-overlay").getByRole("button", { name: "Check now" })).toBeVisible();
});

test("rules data profile shows the automatically advanced edition without an update button", async ({ page }) => {
  const advanced = {
    ...INSTALLED,
    profileId: "commander-rules-2026-10+pin-abcd1234",
    factsSourceSnapshotId: "33333333-3333-4333-8333-333333333333",
  };
  await page.route("**/api/commander-profile/status", (route) =>
    route.fulfill({
      json: {
        state: "available",
        active: advanced,
        candidate: CANDIDATE,
        setup: { state: "unavailable", reason: "profile-already-installed" },
        activation: {
          outcome: "applied",
          reason: null,
          lastCheckedAt: "2026-10-04T12:00:00Z",
          pending: null,
          advanceAvailable: false,
        },
      },
    }),
  );
  await gotoMaintenance(page);
  const setup = profileCard(page);
  await expect(setup).toContainText(advanced.profileId);
  await expect(setup).toContainText(advanced.factsSourceSnapshotId);
  await expect(setup.getByRole("button", { name: "Update to current card data" })).toHaveCount(0);
});

test("a failed automatic check keeps the active profile and names a recoverable reason", async ({ page }) => {
  await page.route("**/api/commander-profile/status", (route) =>
    route.fulfill({
      json: {
        state: "available",
        active: INSTALLED,
        candidate: CANDIDATE,
        setup: { state: "unavailable", reason: "profile-already-installed" },
        activation: {
          outcome: "failed",
          reason: "activation-upgrade-required",
          lastCheckedAt: "2026-10-04T12:00:00Z",
          pending: null,
          advanceAvailable: false,
        },
      },
    }),
  );
  await gotoMaintenance(page);
  const setup = profileCard(page);
  await expect(setup).toContainText(INSTALLED.profileId);
  await expect(setup.locator(".commander-profile-activation [role=status]")).toContainText("last rules check failed");
  await expect(setup).toContainText("needs an update before rules can change automatically");
  await expect(page.locator("#settings-overlay").getByRole("button", { name: "Check now" })).toBeVisible();
});
