import { randomUUID } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import { chromium, expect, type Locator, type Page, test } from "@playwright/test";
import { type DeckDocument, printingIdSchema } from "../../packages/shared/src/index.js";
import {
  continueCollectionImport,
  expectCollectionImportSucceeded,
  resetMainCollection,
  revealCollectionImport,
} from "./collection-import-helpers.js";
import { openDeckAction, openEditableList } from "./deck-actions-helpers.js";

// The acceptance server keeps its local database between browser projects and
// reruns. A per-run suffix prevents stale fixture decks from being selected by
// a later test with the same project-scoped title.
function deckMenuTrigger(page: Page, title: string) {
  return page.getByRole("button", { name: `${title} options` });
}

/** Deck title and artwork edit live in the deck tile's three-dots menu. */
async function openDeckEdit(page: Page, title: string) {
  await deckMenuTrigger(page, title).click();
  await page.getByRole("menuitem", { name: "Edit", exact: true }).click();
}

function deckFixtureTitle(prefix: string, projectName: string) {
  return `${prefix}-${projectName}-${Date.now().toString(36)}`;
}

for (const destination of ["Collection", "Decks"] as const) {
  test(`${destination} loads Cards directory only after its first visit and retains it`, async ({ page }) => {
    await denyNonLoopbackTraffic(page);
    await mockLocalCardImage(page);
    const directoryRequests: string[] = [];
    page.on("request", (request) => {
      if (new URL(request.url()).pathname === "/api/cards/directory") directoryRequests.push(request.url());
    });
    const targetPath = destination === "Collection" ? "/api/collection" : "/api/decks";
    const navName = destination === "Collection" ? "Collections" : destination;
    const targetRead = () =>
      page.waitForResponse((response) => new URL(response.url()).pathname === targetPath && response.status() === 200);
    for (const initial of [true, false]) {
      const loaded = targetRead();
      if (initial) await page.goto(`/#${destination.toLowerCase()}`);
      else await page.reload();
      await (await loaded).finished();
      await expect(page.getByRole("link", { name: navName, exact: true })).toHaveClass(/nav-active/);
      await expect(page.locator(".service-state")).toHaveClass(/service-state--available/);
      expect(directoryRequests).toHaveLength(0);
      await expect(page.locator(".cards-screen")).toHaveCount(0);
    }

    await page.getByRole("link", { name: "Cards", exact: true }).click();
    const rows = page.locator(".card-directory-option");
    await expect(rows.first()).toBeVisible();
    expect(directoryRequests.length).toBeGreaterThan(0);
    const loadMore = page.locator(".cards-screen .show-more");
    await expect
      .poll(async () => (await loadMore.count()) === 0 || (await loadMore.textContent())?.includes("Load more results"))
      .toBe(true);
    const requestCount = directoryRequests.length;
    const retainedRows = await rows.allTextContents();
    for (const tab of [navName, "Cards"] as const) {
      const health = page.waitForResponse(
        (response) => new URL(response.url()).pathname === "/api/health" && response.status() === 200,
      );
      await page.getByRole("link", { name: tab, exact: true }).click();
      await (await health).finished();
      await expect(page.getByRole("link", { name: tab, exact: true })).toHaveClass(/nav-active/);
    }
    await expect(rows.first()).toBeVisible();
    expect(await rows.allTextContents()).toEqual(retainedRows);
    expect(directoryRequests).toHaveLength(requestCount);
  });
}

test("core navigation renders without serious accessibility violations", async ({ page }) => {
  await page.goto("/#cards");
  await expect(page.getByRole("heading", { name: "Browse every card", exact: true })).toBeVisible();

  for (const destination of ["Collections", "Decks", "Cards"] as const) {
    await page.getByRole("link", { name: destination, exact: true }).click();
    await expect(page.locator("main")).toBeVisible();

    const results = await new AxeBuilder({ page }).analyze();
    const blocking = results.violations.filter(
      (violation) => violation.impact === "critical" || violation.impact === "serious",
    );
    expect(
      blocking,
      `${destination}: ${blocking.map((violation) => `${violation.id}: ${violation.help}`).join("\n")}`,
    ).toEqual([]);
  }
});

test("Cards and Collection keep Add to deck inside short viewport edges", async ({ page }, testInfo) => {
  test.skip(
    testInfo.project.name === "chromium-mobile",
    "The desktop project exercises the explicit desktop and mobile-sized viewport matrix.",
  );
  const viewportMargin = 16;
  const assertFits = async (panel: Locator) => {
    await expect(panel).toBeVisible();
    await expect
      .poll(async () => {
        const box = await panel.boundingBox();
        const viewport = page.viewportSize();
        return Boolean(
          box &&
            viewport &&
            box.x >= viewportMargin &&
            box.y >= viewportMargin &&
            box.x + box.width <= viewport.width - viewportMargin &&
            box.y + box.height <= viewport.height - viewportMargin,
        );
      })
      .toBe(true);
    return panel;
  };
  const assertPanelFits = () => assertFits(page.getByRole("dialog", { name: /Add .* to a deck or wishlist/ }));
  const assertMenuFits = () => assertFits(page.getByRole("menu", { name: /^Add / }));

  await page.route(/\/api\/collection\?/, async (route) => {
    await route.fulfill({
      json: {
        sourceNamespace: "primary-collection",
        activeSnapshotId: "80000000-0000-4000-8000-000000000001",
        previousSnapshotId: null,
        sourceKind: "manual",
        totalLots: 1,
        totalQuantity: 1,
        matchingLots: 1,
        matchingQuantity: 1,
        currentValue: { state: "unknown", reason: "no-known-prices", pricedLots: 0, pricedQuantity: 0 },
        offset: 0,
        limit: 60,
        items: [
          {
            snapshotId: "80000000-0000-4000-8000-000000000001",
            lotId: "90000000-0000-4000-8000-000000000001",
            oracleId: "10000000-0000-4000-8000-000000000002",
            condition: "near_mint",
            quantity: 1,
            sourceKind: "manual",
            sourceNamespace: "primary-collection",
            createdAt: "2026-09-25T12:00:00.000Z",
            cardName: "Fixture Candidate",
            comparisonPrice: { state: "missing" },
          },
        ],
      },
    });
  });

  await page.setViewportSize({ width: 1917, height: 879 });
  await page.goto("/#collection/main");
  const collectionTrigger = page.getByRole("button", { name: "Add Fixture Candidate to a deck or wishlist" });
  await expect(collectionTrigger).toHaveCSS("width", "18px");
  await expect(collectionTrigger).toHaveCSS("height", "18px");
  await collectionTrigger.click();
  // IA-102: Escape closes the menu even though focus never left the trigger.
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: /Add .* to a deck or wishlist/ })).toHaveCount(0);
  await expect(collectionTrigger).toBeFocused();
  await collectionTrigger.click();
  await assertMenuFits();
  await page.getByRole("menuitem", { name: "Add to new deck…" }).click();
  await assertPanelFits();
  await page.setViewportSize({ width: 390, height: 640 });
  await assertPanelFits();
  await page.keyboard.press("Escape");
  await expect(collectionTrigger).toBeFocused();

  // A click retried on a still-moving tile scrolls the page smoothly, and that late scroll would close the menu.
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.setViewportSize({ width: 1917, height: 879 });
  await page.goto("/#cards");
  const cardsTriggers = page.locator(".card-directory-option .add-to-deck-trigger");
  const firstCardsTrigger = cardsTriggers.first();
  const secondCardsTrigger = cardsTriggers.nth(1);
  await expect(firstCardsTrigger).toBeVisible();
  await expect(secondCardsTrigger).toBeVisible();
  await expect(firstCardsTrigger).toHaveCSS("width", "18px");
  await expect(firstCardsTrigger).toHaveCSS("height", "18px");
  await firstCardsTrigger.click();
  await assertMenuFits();
  await secondCardsTrigger.click();
  await expect(page.getByRole("menu", { name: /^Add / })).toHaveCount(1);
  await expect(firstCardsTrigger).toHaveAttribute("aria-expanded", "false");
  await expect(secondCardsTrigger).toHaveAttribute("aria-expanded", "true");
  await assertMenuFits();
  await page.getByRole("menuitem", { name: "Add to existing deck…" }).click();
  await assertPanelFits();
  // The two fixture rows fit inside the full desktop viewport, so scrolling to
  // the document bottom can be a no-op and leave the still-visible trigger open.
  // Use a short viewport to create real scroll travel (the panel must still fit),
  // then prove the scroll changed position and moved the trigger off screen before
  // asserting the scroll listener dismissed the panel.
  const scrollBefore = await page.evaluate(() => window.scrollY);
  await page.setViewportSize({ width: 1917, height: 480 });
  await assertPanelFits();
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(scrollBefore);
  const triggerAfterScroll = await secondCardsTrigger.boundingBox();
  expect(triggerAfterScroll).not.toBeNull();
  expect(triggerAfterScroll!.y + triggerAfterScroll!.height).toBeLessThanOrEqual(0);
  await expect(page.getByRole("dialog", { name: /Add .* to a deck or wishlist/ })).toBeHidden();
  await expect(secondCardsTrigger).toHaveAttribute("aria-expanded", "false");
  await page.setViewportSize({ width: 1917, height: 879 });
  await secondCardsTrigger.scrollIntoViewIfNeeded();
  await secondCardsTrigger.click();
  await assertMenuFits();
  await page.mouse.click(10, 10);
  await expect(page.getByRole("menu", { name: /^Add / })).toBeHidden();
  await expect(secondCardsTrigger).toHaveAttribute("aria-expanded", "false");
});

test("Cards and Collection apply removable pinned Commander-context filters @mobile", async ({ page }, testInfo) => {
  test.setTimeout(60_000);
  if (testInfo.project.name === "chromium-mobile") await page.setViewportSize({ width: 390, height: 844 });

  const commanderOracleId = "10000000-0000-4000-8000-000000000001";
  const candidateOracleId = "10000000-0000-4000-8000-000000000002";
  const catalogSnapshotId = "70000000-0000-4000-8000-000000000001";
  const collectionSnapshotId = "80000000-0000-4000-8000-000000000001";
  const lotId = "90000000-0000-4000-8000-000000000001";
  let cardsFilters: unknown[] = [];
  let collectionFilters: unknown[] = [];

  await page.route(/\/api\/cards\/search\?/, async (route) => {
    await route.fulfill({
      json: {
        query: "Fixture Commander",
        matches: [
          {
            oracleId: commanderOracleId,
            canonicalName: "Fixture Commander",
            matchedName: "Fixture Commander",
            matchKind: "primary",
            sourceSnapshotId: catalogSnapshotId,
          },
        ],
      },
    });
  });
  await page.route(/\/api\/cards\/commander-context\?/, async (route) => {
    await route.fulfill({
      json: {
        state: "available",
        selection: { commanderOracleIds: [commanderOracleId] },
        profileId: "commander-2026-09-25-v1",
        effectiveDate: "2026-09-25",
        catalogSnapshotId,
        commanders: [{ oracleId: commanderOracleId, englishName: "Fixture Commander" }],
        colorIdentity: ["W"],
        pairing: "single",
      },
    });
  });
  await page.route(/\/api\/cards\/directory\?/, async (route) => {
    const rawFilters = new URL(route.request().url()).searchParams.get("filters");
    cardsFilters = rawFilters ? JSON.parse(rawFilters) : [];
    await route.fulfill({
      json: {
        offset: 0,
        limit: 60,
        totalCards: 1,
        cards: [
          {
            oracleId: candidateOracleId,
            canonicalName: "Fixture Candidate",
            matchedName: "Fixture Candidate",
            matchKind: "primary",
          },
        ],
      },
    });
  });
  await page.route(/\/api\/collection\?/, async (route) => {
    const rawFilters = new URL(route.request().url()).searchParams.get("filters");
    collectionFilters = rawFilters ? JSON.parse(rawFilters) : [];
    await route.fulfill({
      json: {
        sourceNamespace: "primary-collection",
        activeSnapshotId: collectionSnapshotId,
        previousSnapshotId: null,
        sourceKind: "manual",
        totalLots: 1,
        totalQuantity: 1,
        matchingLots: 1,
        matchingQuantity: 1,
        currentValue: { state: "unknown", reason: "no-known-prices", pricedLots: 0, pricedQuantity: 0 },
        offset: 0,
        limit: 60,
        items: [
          {
            snapshotId: collectionSnapshotId,
            lotId,
            oracleId: candidateOracleId,
            condition: "near_mint",
            quantity: 1,
            sourceKind: "manual",
            sourceNamespace: "primary-collection",
            createdAt: "2026-09-25T12:00:00.000Z",
            cardName: "Fixture Candidate",
            comparisonPrice: { state: "missing" },
          },
        ],
      },
    });
  });

  const selectCommander = async (dialog: Locator) => {
    await dialog.getByLabel("Find a Commander").fill("Fixture Commander");
    await dialog.getByRole("button", { name: "Fixture Commander", exact: true }).click();
    await expect(dialog.getByText(/Fixture Commander · commander-2026-09-25-v1 · effective 2026-09-25/)).toBeVisible();
    await expect(dialog.getByText("Multiple outcomes use Any semantics.", { exact: true })).toBeVisible();
    await expect(dialog.getByLabel("Combined Commander color identity")).toBeVisible();
  };

  await page.goto("/#cards");
  await expect(page.getByRole("heading", { name: "Browse every card", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Filters", exact: true }).click();
  let dialog = page.getByRole("dialog", { name: "Filters" });
  // Each control has one distinct name, including the two close affordances.
  const cardFiltersOverlay = page.locator(".filter-overlay");
  await expect(cardFiltersOverlay.getByRole("button", { name: "Close filters", exact: true })).toHaveCount(1);
  await expect(cardFiltersOverlay.getByRole("button", { name: "Dismiss filters", exact: true })).toHaveCount(1);
  await expect(dialog.getByLabel("Language", { exact: true })).toHaveCount(1);
  await expect(dialog.getByRole("group", { name: "Finish", exact: true })).toHaveCount(1);
  await expect(dialog.getByRole("button", { name: "Clear all", exact: true })).toHaveCount(1);
  await dialog.getByRole("button", { name: "Saved filters", exact: true }).click();
  await expect(dialog.getByLabel("Save this combination", { exact: true })).toHaveCount(1);
  await expect(dialog.getByRole("button", { name: "Save filter combination", exact: true })).toHaveCount(1);
  await expect(dialog.getByLabel("Use a saved combination", { exact: true })).toHaveCount(1);
  await expect(dialog.getByRole("button", { name: "Apply saved filter combination", exact: true })).toHaveCount(1);
  await expect(dialog.getByRole("button", { name: "Delete saved filter combination", exact: true })).toHaveCount(1);
  await selectCommander(dialog);
  const cardColors = dialog.getByRole("group", { name: "Commander colors" });
  await cardColors.getByLabel("Unknown", { exact: true }).check();
  await cardColors.getByRole("button", { name: "Apply color outcomes" }).click();
  await expect
    .poll(() => cardsFilters)
    .toEqual([
      {
        kind: "commander-color",
        context: { commanderOracleIds: [commanderOracleId] },
        match: "any",
        outcomes: ["within", "unknown"],
      },
    ]);
  await expect(page.getByRole("list", { name: "Active filters" })).toContainText("commander colors:any within/unknown");
  // Escape closes the drawer and returns focus to its Filters trigger.
  await page.keyboard.press("Escape");
  await expect(cardFiltersOverlay).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Filters", exact: true })).toBeFocused();
  expect(await page.evaluate(() => document.activeElement !== document.body)).toBe(true);
  await page.getByRole("button", { name: "Remove commander colors:any within/unknown" }).click();
  await expect.poll(() => cardsFilters).toEqual([]);

  await page.getByRole("link", { name: "Collections", exact: true }).click();
  // The Collection tab now opens an overview; select the primary entry to reach
  // the Main explorer/import this test exercises.
  await page.getByRole("link", { name: "Main collection", exact: true }).click();
  await expect(page.locator(".collection-page:not(.collection-overview):visible .collection-detail-title")).toHaveText(
    "Your collection",
  );
  await page.getByRole("button", { name: "Filters", exact: true }).click();
  dialog = page.getByRole("dialog", { name: "Filter this binder" });
  const collectionFiltersOverlay = page.locator(".filter-overlay");
  await expect(collectionFiltersOverlay.getByRole("button", { name: "Close filters", exact: true })).toHaveCount(1);
  await expect(collectionFiltersOverlay.getByRole("button", { name: "Dismiss filters", exact: true })).toHaveCount(1);
  await expect(dialog.getByRole("group", { name: "Finish", exact: true })).toHaveCount(1);
  await expect(dialog.getByLabel("Language", { exact: true })).toHaveCount(1);
  await expect(dialog.getByRole("button", { name: "Clear all", exact: true })).toHaveCount(1);
  await dialog.getByRole("button", { name: "Saved filters", exact: true }).click();
  await expect(dialog.getByLabel("Save this combination", { exact: true })).toHaveCount(1);
  await expect(dialog.getByRole("button", { name: "Save filter combination", exact: true })).toHaveCount(1);
  await expect(dialog.getByLabel("Use a saved combination", { exact: true })).toHaveCount(1);
  await expect(dialog.getByRole("button", { name: "Apply saved filter combination", exact: true })).toHaveCount(1);
  await expect(dialog.getByRole("button", { name: "Delete saved filter combination", exact: true })).toHaveCount(1);
  await selectCommander(dialog);
  const collectionLegality = dialog.getByRole("group", { name: "Commander legality" });
  await expect(collectionLegality.getByLabel("Unknown", { exact: true })).toBeVisible();
  await collectionLegality.getByRole("button", { name: "Apply legality outcomes" }).click();
  await expect
    .poll(() => collectionFilters)
    .toEqual([
      {
        kind: "commander-legality",
        context: { commanderOracleIds: [commanderOracleId] },
        match: "any",
        outcomes: ["legal"],
      },
    ]);

  const accessibility = await new AxeBuilder({ page }).include(".filter-overlay-panel").analyze();
  expect(
    accessibility.violations.filter((violation) => violation.impact === "critical" || violation.impact === "serious"),
  ).toEqual([]);
  const dimensions = await page.evaluate(() => ({
    width: document.documentElement.clientWidth,
    scrollWidth: document.documentElement.scrollWidth,
  }));
  expect(dimensions.scrollWidth).toBeLessThanOrEqual(dimensions.width);
  // Escape closes the collection drawer and returns focus to its Filters trigger.
  await page.keyboard.press("Escape");
  await expect(collectionFiltersOverlay).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Filters", exact: true })).toBeFocused();
  expect(await page.evaluate(() => document.activeElement !== document.body)).toBe(true);
  await expect(page.getByRole("list", { name: "Active filters" })).toContainText("commander status:any legal");
  await page.getByRole("button", { name: "Remove commander status:any legal" }).click();
  await expect.poll(() => collectionFilters).toEqual([]);
});

test("Decks import dialog is keyboard reachable and the page does not overflow horizontally @mobile", async ({
  page,
}) => {
  await page.goto("/#decks");
  await expect(page.getByRole("heading", { name: "Decks", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Import", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Import a deck" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText("From file", { exact: true })).toBeVisible();
  const dialogBox = await dialog.boundingBox();
  const viewport = page.viewportSize();
  expect(dialogBox).not.toBeNull();
  expect(viewport).not.toBeNull();
  expect(dialogBox!.width).toBeLessThan(viewport!.width);
  expect(dialogBox!.height).toBeLessThan(viewport!.height);
  expect(Math.abs(dialogBox!.x + dialogBox!.width / 2 - viewport!.width / 2)).toBeLessThanOrEqual(1);
  expect(Math.abs(dialogBox!.y + dialogBox!.height / 2 - viewport!.height / 2)).toBeLessThanOrEqual(1);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();

  const dimensions = await page.evaluate(() => ({
    width: document.documentElement.clientWidth,
    scrollWidth: document.documentElement.scrollWidth,
  }));
  expect(dimensions.scrollWidth).toBeLessThanOrEqual(dimensions.width);
});

test("Decks validates the draft header on demand without requesting legality @mobile", async ({ page }, testInfo) => {
  test.setTimeout(120_000);
  if (testInfo.project.name === "chromium-mobile") await page.setViewportSize({ width: 390, height: 844 });
  type Scenario = "invalid" | "unknown" | "valid";
  let scenario: Scenario = "invalid";
  let legalityRequests = 0;
  const requestedVersions: string[] = [];

  await page.route(/\/api\/decks\/[^/]+\/legality(?:\?|$)/, async (route) => {
    legalityRequests += 1;
    await route.fulfill({ status: 500, json: { error: "Everyday validation must not request legality" } });
  });
  await page.route(/\/api\/decks\/[^/]+\/validation\?versionId=/, async (route) => {
    const url = new URL(route.request().url());
    const versionId = url.searchParams.get("versionId");
    const deckId = decodeURIComponent(url.pathname.split("/")[3] ?? "");
    if (!versionId) return route.fulfill({ status: 400, json: { error: "Missing fixture version" } });
    requestedVersions.push(versionId);
    const issues = {
      invalid: ["commander-missing"],
      unknown: ["card-color-unknown"],
      valid: [],
    }[scenario];
    return route.fulfill({
      status: 200,
      json: {
        state: "evaluated",
        deckId,
        deckVersionId: versionId,
        deckRevision: 1,
        result: {
          schemaVersion: 1,
          state: scenario,
          format: "commander-paper-multiplayer",
          playableQuantity: 100,
          requiredPlayableQuantity: 100,
          issues,
        },
      },
    });
  });

  await page.goto("/#decks");
  const deckTitle = deckFixtureTitle("validation", testInfo.project.name);
  await page.getByRole("button", { name: "Create new deck", exact: true }).click();
  const createDialog = page.getByRole("dialog", { name: "Create New Deck" });
  await createDialog.getByRole("textbox", { name: "Deck name" }).fill(deckTitle);
  await createDialog.getByRole("button", { name: "Create", exact: true }).click();
  await expect(page.getByRole("heading", { name: deckTitle, exact: true })).toBeVisible();

  const summary = page.getByRole("region", { name: "Deck validation summary" });
  await expect(summary).toBeVisible();
  // No deck-kit route and no price for this fixture, so neither chip is shown.
  await expect(summary).toContainText("Commander");
  await expect(summary).toContainText("0/100 cards");
  await expect(summary.locator(".deck-validation-state--in-progress")).toHaveText("Not legal yet");
  await expect(summary.locator(".deck-price-summary")).toHaveCount(0);
  await expect(summary.locator(".deck-validation-bracket")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Validate", exact: true })).toHaveCount(0);
  const statusHelp = page.locator(".deck-validation-status-help-trigger");
  await statusHelp.focus();
  await expect(page.getByRole("tooltip")).toContainText("Set a Commander");
  await expect(page.getByRole("tooltip")).toContainText("100 more cards");
  expect(legalityRequests).toBe(0);

  const deckContent = page.locator(".deck-content");
  const columnsView = page.getByRole("button", { name: "Columns", exact: true });
  const listView = page.getByRole("button", { name: "List", exact: true });
  await expect(listView).toHaveAttribute("aria-pressed", "true");
  await expect(deckContent).toHaveClass(/deck-content--list/);
  await columnsView.click();
  await expect(columnsView).toHaveAttribute("aria-pressed", "true");
  await listView.click();
  await expect(deckContent).toHaveClass(/deck-content--list/);
  await expect(listView).toHaveAttribute("aria-pressed", "true");
  await page.reload();
  await expect(page.getByRole("heading", { name: deckTitle, exact: true })).toBeVisible();
  await expect(page.locator(".deck-content")).toHaveClass(/deck-content--list/);
  await expect(page.getByRole("button", { name: "List", exact: true })).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("button", { name: "Columns", exact: true }).click();
  await expect(page.locator(".deck-content")).toHaveClass(/deck-content--columns/);

  // Seed 100 playable cards and one Commander so the header can leave Incomplete.
  const deckId = page.url().match(/#decks\/([0-9a-f-]+)/i)![1]!;
  const health = await (await page.request.get("/api/health")).json();
  const headers = { Origin: "http://127.0.0.1:4311", "x-mtg-tool-write-token": health.writeToken };
  const current = await (await page.request.get(`/api/decks/${deckId}`)).json();
  const entries = Array.from({ length: 100 }, (_, index) => ({
    entryId: randomUUID(),
    name: index === 0 ? "Fixture Commander" : `Fixture Card ${String(index).padStart(2, "0")}`,
    board: index === 0 ? "commander" : "mainboard",
    quantity: 1,
    identity: { state: "unknown", unresolvedId: randomUUID(), reason: "unresolved" },
    printing: { state: "unlocked" },
  }));
  const savedDeck = await page.request.post(`/api/decks/${deckId}/versions`, {
    headers,
    data: {
      document: { ...current.document, version: { ...current.document.version, entries } },
      expectedActiveVersionId: current.document.version.versionId,
      expectedCatalogReview: current.catalogReview,
    },
  });
  expect(savedDeck.ok(), await savedDeck.text()).toBe(true);
  await page.reload();
  // A new version has no stored validation until explicitly checked.
  await page.getByRole("button", { name: "Validate", exact: true }).click();
  await expect(summary.locator(".deck-validation-state--invalid")).toHaveText("Not legal · 1 issue");
  await expect(summary.locator(".deck-validation-popover")).toHaveCount(0);
  await expect(summary.locator(".deck-issues-list")).toContainText("The deck has no Commander.");

  await openEditableList(page);
  const search = page.getByRole("searchbox", { name: "Search cards to add" });
  await search.fill("Fixture Lore");
  await page
    .getByRole("group", { name: "Card search results" })
    .getByRole("button", { name: "Fixture Lore", exact: true })
    .click();
  const validate = page.getByRole("button", { name: "Validate", exact: true });
  await expect(validate).toBeVisible();
  await validate.click();
  await expect(summary.locator(".deck-validation-state--invalid")).toHaveText("Not legal · 1 issue");
  await expect(summary.locator(".deck-issues-list")).toContainText("The deck has no Commander.");

  scenario = "unknown";
  await page.getByRole("button", { name: "Increase Fixture Lore quantity" }).click({ force: true });
  await expect(validate).toBeVisible();
  await validate.click();
  await expect(summary.locator(".deck-validation-state--unknown")).toHaveText("Unknown");
  await summary.locator(".deck-validation-state-trigger").click();
  await expect(summary.locator(".deck-validation-popover")).toContainText("sourced color identity is unavailable");
  await page.keyboard.press("Escape");

  scenario = "valid";
  await page.getByRole("button", { name: "Increase Fixture Lore quantity" }).click({ force: true });
  await expect(validate).toBeVisible();
  await validate.click();
  await expect(summary.locator(".deck-validation-state--valid")).toHaveText("Legal");
  await expect(summary.locator(".deck-validation-popover")).toHaveCount(0);
  await expect(summary.locator(".deck-validation-state-trigger")).toHaveCount(0);

  await expect(page.locator("[data-save-state]")).toHaveAttribute("data-save-state", "idle", { timeout: 10_000 });
  await page.getByRole("button", { name: "Build mode", exact: true }).click();
  await page.getByRole("button", { name: "List", exact: true }).click();
  await expect(page.locator(".deck-content")).toHaveClass(/deck-content--list/);
  if (testInfo.project.name === "chromium-desktop") {
    const hoverPreview = page.locator(".deck-list-preview");
    await expect(hoverPreview).toBeVisible();
    await expect(hoverPreview.locator(".deck-list-preview-title")).toContainText("Fixture Lore");
    const loreRow = page.locator(".deck-entry-row").filter({ hasText: "Fixture Lore" });
    await loreRow
      .getByRole("button", { name: /View Fixture Lore card details/ })
      .first()
      .hover();
    await expect(hoverPreview.locator(".deck-list-preview-title")).toContainText("Fixture Lore");
  }

  await page.locator(".deck-history-disclosure summary").click();
  const versionSelect = page.getByLabel("Choose a saved deck state");
  const versionOptions = await versionSelect.locator("option").evaluateAll((elements) =>
    elements.map((element) => ({
      value: (element as HTMLOptionElement).value,
      text: element.textContent ?? "",
      current: element.textContent?.includes("current") ?? false,
    })),
  );
  const oldestVersionId = versionOptions.find((option) => option.text.startsWith("Change 1 "))?.value;
  const currentVersionId = versionOptions.find((option) => option.current)?.value;
  expect(oldestVersionId).toBeTruthy();
  expect(currentVersionId).toBeTruthy();
  await versionSelect.selectOption(oldestVersionId!);
  await expect(summary.locator(".deck-validation-state--in-progress")).toHaveText("Not legal yet");
  await versionSelect.selectOption(currentVersionId!);
  await expect(summary.locator(".deck-validation-state--valid")).toHaveText("Legal");

  // An edit and the saved undo each create a version that needs validation.
  const mainCard = (name: string) =>
    page.locator('section[aria-label="Mainboard"] .deck-entry-row').filter({ hasText: name });
  const removeOne = (name: string) =>
    mainCard(name)
      .getByRole("button", { name: `Decrease ${name} quantity and remove it from the deck` })
      .click({ force: true });
  await removeOne("Fixture Card 01");
  await expect(summary.locator(".deck-validation-state--valid")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Validate", exact: true })).toBeVisible();
  await expect(page.locator("[data-save-state]")).toHaveAttribute("data-save-state", "idle", { timeout: 10_000 });
  await page.getByRole("button", { name: "Undo deck change" }).click();
  await expect(summary.locator(".deck-validation-state--valid")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Validate", exact: true })).toBeVisible();
  await expect(page.locator("[data-save-state]")).toHaveAttribute("data-save-state", "idle", { timeout: 10_000 });

  // Default view: four removals take 103 -> 99, so the gate reads the draft count immediately.
  for (const name of ["Fixture Card 01", "Fixture Card 02", "Fixture Card 03", "Fixture Card 04"])
    await removeOne(name);
  await expect(summary.locator(".deck-validation-state--in-progress")).toHaveText("Not legal yet");
  await expect(page.getByRole("button", { name: "Validate", exact: true })).toHaveCount(0);
  await expect(page.locator("[data-save-state]")).toHaveAttribute("data-save-state", "idle", { timeout: 10_000 });

  // Build mode keeps its manual draft at 99 -> add one card = 100, remove one = 99, before Save.
  await openEditableList(page);
  const buildSearch = page.getByRole("searchbox", { name: "Search cards to add" });
  await buildSearch.fill("Fixture Lore");
  await page
    .getByRole("group", { name: "Card search results" })
    .getByRole("button", { name: "Fixture Lore", exact: true })
    .click();
  await expect(page.getByRole("button", { name: "Validate", exact: true })).toBeVisible();
  await removeOne("Fixture Card 05");
  await expect(summary.locator(".deck-validation-state--in-progress")).toHaveText("Not legal yet");
  await expect(page.getByRole("button", { name: "Validate", exact: true })).toHaveCount(0);
  expect(new Set(requestedVersions).size).toBeGreaterThanOrEqual(2);
  expect(legalityRequests).toBe(0);

  const dimensions = await page.evaluate(() => ({
    width: document.documentElement.clientWidth,
    scrollWidth: document.documentElement.scrollWidth,
  }));
  expect(dimensions.scrollWidth).toBeLessThanOrEqual(dimensions.width);
  const results = await new AxeBuilder({ page }).include(".deck-validation-summary").analyze();
  expect(
    results.violations.filter((violation) => violation.impact === "critical" || violation.impact === "serious"),
  ).toEqual([]);
});

test("Deck card previews preload for the listed deck, so the first hover needs no printing request", async ({
  page,
}, testInfo) => {
  test.setTimeout(60_000);
  test.skip(testInfo.project.name !== "chromium-desktop", "First-hover preload is measured on the desktop deck list.");
  await mockLocalCardImage(page);
  const printingRequests: string[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/cards/printings") printingRequests.push(request.url());
  });
  await page.goto("/#decks");
  const deckTitle = deckFixtureTitle("preload", testInfo.project.name);
  const source = "1 Fixture Dawn // Fixture Dusk\n1 Fixture Lore (LORE) L01";
  const transfer = await page.evaluateHandle(
    ({ content, title }) => {
      const data = new DataTransfer();
      data.items.add(new File([content], `${title}.txt`, { type: "text/plain" }));
      return data;
    },
    { content: source, title: deckTitle },
  );
  await page.locator(".topbar").dispatchEvent("dragover", { dataTransfer: transfer });
  await page.locator(".deck-file-global-drop").dispatchEvent("drop", { dataTransfer: transfer });
  const dialog = page.getByRole("dialog", { name: "Import a deck" });
  await expect(dialog.getByRole("status")).toContainText("2 rows · 2 copies · 2 matched");
  await dialog.getByRole("button", { name: "Create deck" }).click();
  await expect(page.getByRole("heading", { name: deckTitle, exact: true })).toBeVisible();
  await expect(page.locator(".deck-entry-row")).toHaveCount(2);

  const deckId = await page.evaluate(() => location.hash.split("/")[1] ?? "");
  const { document } = (await (await page.request.get(`/api/decks/${deckId}`)).json()) as { document: DeckDocument };
  const loreEntry = document.version.entries.find((entry) => entry.name === "Fixture Lore");
  if (loreEntry?.printing.state !== "printing") throw new Error("Fixture Lore must carry an exact printing");
  const lorePrintingId = loreEntry.printing.printingId;

  // The preload, not the hover, fetches the listed card's printing payload.
  const previewRequests = () =>
    printingRequests.filter((url) => url.includes(lorePrintingId) && url.includes("currency=USD"));
  await expect.poll(() => previewRequests().length, { timeout: 20_000 }).toBe(1);
  const before = previewRequests().length;
  const loreRow = page.locator(".deck-entry-row").filter({ hasText: "Fixture Lore" });
  await loreRow
    .getByRole("button", { name: /View Fixture Lore card details/ })
    .first()
    .hover();
  await expect(page.locator(".deck-list-preview-title")).toContainText("Fixture Lore");
  expect(previewRequests().length).toBe(before);

  // The payload URL carries no finish, so foil and nonfoil copies of one printing
  // share one preload request. Two entries, one request.
  const health = await (await page.request.get("/api/health")).json();
  const headers = { Origin: "http://127.0.0.1:4311", "x-mtg-tool-write-token": health.writeToken };
  const created = await page.request.post("/api/decks", { headers, data: { title: `${deckTitle} finishes` } });
  expect(created.ok(), await created.text()).toBe(true);
  const saved = await created.json();
  const printingId = "20000000-0000-4000-8000-000000000001";
  const oracleId = "10000000-0000-4000-8000-000000000001";
  const finishDocument = {
    ...saved.document,
    version: {
      ...saved.document.version,
      entries: ["foil", "nonfoil"].map((finish) => ({
        entryId: randomUUID(),
        name: "Fixture Dawn // Fixture Dusk",
        board: "mainboard",
        quantity: 1,
        identity: { state: "known", oracleId },
        printing: { state: "printing", printingId, finish: { state: "exact", value: finish } },
      })),
    },
  };
  const revised = await page.request.post(`/api/decks/${finishDocument.deckId}/versions`, {
    headers,
    data: {
      document: finishDocument,
      expectedActiveVersionId: finishDocument.version.versionId,
      expectedCatalogReview: saved.catalogReview,
    },
  });
  expect(revised.ok(), await revised.text()).toBe(true);
  const finishDeck = (await revised.json()).document as DeckDocument;
  // Measure a cold payload independently of the preceding deck's preview cache.
  await page.goto("about:blank");
  let releasePrinting!: () => void;
  const heldPrinting = new Promise<void>((resolve) => {
    releasePrinting = resolve;
  });
  await page.route(`**/api/cards/printings?printingId=${printingId}&scope=printing&currency=USD`, async (route) => {
    await heldPrinting;
    await route.continue();
  });
  printingRequests.length = 0;
  await page.goto(`/#decks/${finishDeck.deckId}`);
  await expect(page.locator(".deck-entry-row")).toHaveCount(2);
  await expect.poll(() => printingRequests.length, { timeout: 20_000 }).toBe(1);
  releasePrinting();
  const preview = page.getByRole("complementary", { name: "Deck card", exact: true });
  await expect(preview.locator(".deck-list-preview-title")).toBeVisible();
  for (const [finish, label] of [
    ["foil", "Foil"],
    ["nonfoil", "Regular"],
  ] as const) {
    const entry = finishDeck.version.entries.find(
      (entry) =>
        entry.printing.state === "printing" &&
        entry.printing.finish.state === "exact" &&
        entry.printing.finish.value === finish,
    )!;
    await page
      .locator(`[data-entry-id="${entry.entryId}"]`)
      .getByRole("button", { name: /View .* card details/ })
      .first()
      .hover();
    await expect(preview.locator(".deck-list-preview-number")).toContainText(label);
    expect(printingRequests.length).toBe(1);
  }
});

test("Decks accepts viewport-wide file drops, keeps import available, and loads exact deck art @mobile", async ({
  page,
}, testInfo) => {
  await page.route("**/api/images/**", (route) =>
    route.fulfill({
      status: 200,
      contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="420"><rect width="300" height="420" fill="#244236"/></svg>',
    }),
  );
  await page.goto("/#decks");
  const deckTitle = deckFixtureTitle("fixture", testInfo.project.name);
  const source = Array.from({ length: 60 }, () => "1 Fixture Lore (LORE) L01").join("\n");
  const transfer = await page.evaluateHandle(
    ({ content, title }) => {
      const data = new DataTransfer();
      data.items.add(new File([content], `${title}.txt`, { type: "text/plain" }));
      return data;
    },
    { content: source, title: deckTitle },
  );

  // The top navigation is outside the centered Decks content column.
  await page.locator(".topbar").dispatchEvent("dragover", { dataTransfer: transfer });
  const pageDrop = page.locator(".deck-file-global-drop");
  await expect(pageDrop).toBeVisible();
  await pageDrop.dispatchEvent("drop", { dataTransfer: transfer });

  const dialog = page.getByRole("dialog", { name: "Import a deck" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText(/60 rows · 60 copies/)).toBeVisible();
  const create = dialog.getByRole("button", { name: "Create deck" });
  await expect(create).toBeVisible();
  const deckName = dialog.getByLabel("Deck name");
  await expect(dialog.locator(".collection-import-name").first()).toHaveCSS("display", "grid");
  const deckNameBox = await deckName.boundingBox();
  const createBox = await create.boundingBox();
  const viewport = page.viewportSize();
  expect(deckNameBox).not.toBeNull();
  expect(createBox).not.toBeNull();
  await expect(dialog.getByRole("combobox", { name: "Deck format" })).toHaveValue("commander-paper-multiplayer");
  expect(createBox!.y).toBeGreaterThanOrEqual(deckNameBox!.y + deckNameBox!.height);
  expect(createBox!.x).toBeGreaterThanOrEqual(0);
  expect(createBox!.x + createBox!.width).toBeLessThanOrEqual(viewport!.width + 1);
  expect(createBox!.y + createBox!.height).toBeLessThanOrEqual(viewport!.height + 1);

  await create.click();
  // The dedicated deck page shows the title once, in the top heading.
  await expect(page.getByRole("heading", { name: deckTitle, exact: true })).toHaveCount(1);
  if (testInfo.project.name === "chromium-desktop") {
    await page.getByRole("button", { name: "Columns", exact: true }).click();
    await openEditableList(page);
    const cardScroller = page.locator(".deck-list-card-column");
    const previewAnchor = page.locator(".deck-list-preview-anchor");
    const previewRail = page.locator(".deck-list-preview");
    const previewWorkspace = page.locator(".deck-list-workspace");
    const topbarHeight = (await page.locator(".topbar").boundingBox())!.height;
    const buildTabsHeight = await page.locator(".build-tabs").evaluate((tabs) => (tabs as HTMLElement).offsetHeight);
    const constructionControls = page.locator(".build-bar");
    // The preview pins below the sticky Cards and Stats tabs.
    const pinnedPreviewTop = topbarHeight + buildTabsHeight + 8;
    await expect(previewAnchor).toHaveCSS("position", "sticky");
    await expect(previewAnchor).toHaveCSS("top", `${pinnedPreviewTop}px`);
    await expect(previewRail).toBeVisible();
    await expect(cardScroller).toHaveCSS("overflow-y", "visible");
    expect(
      await page.evaluate(() => document.documentElement.scrollHeight > document.documentElement.clientHeight),
    ).toBe(true);

    const firstCard = cardScroller.locator(".deck-entry-row").first();
    const firstCardImage = firstCard.locator(".deck-entry-thumbnail");
    const quantityOverlay = firstCard.locator(".deck-entry-edit-controls");
    await expect(firstCardImage.locator("img")).toHaveAttribute("src", /\/normal$/);
    await expect(quantityOverlay).toHaveCSS("opacity", "0");
    await firstCard.hover();
    await expect(quantityOverlay).toHaveCSS("opacity", "1");
    const imageBox = await firstCardImage.boundingBox();
    const overlayBox = await quantityOverlay.boundingBox();
    expect(imageBox).not.toBeNull();
    expect(overlayBox).not.toBeNull();
    expect(imageBox!.width).toBeGreaterThan(150);
    // #1072's 4 px gaps and 5ch field make the three-control stepper 98 px at this
    // card width. It must stay a compact control, not a card-wide band.
    expect(overlayBox!.width).toBeLessThan(imageBox!.width * 0.6);
    expect(overlayBox!.x).toBeGreaterThanOrEqual(imageBox!.x);
    expect(overlayBox!.y).toBeGreaterThan(imageBox!.y + imageBox!.height / 2);
    expect(overlayBox!.x + overlayBox!.width).toBeLessThanOrEqual(imageBox!.x + imageBox!.width + 1);
    expect(overlayBox!.y + overlayBox!.height).toBeLessThanOrEqual(imageBox!.y + imageBox!.height + 1);

    // Hovering the first card may scroll it into view; start the sticky check
    // from the top so "before" is the unstuck position it is meant to measure.
    await page.evaluate(() => window.scrollTo(0, 0));
    const before = {
      preview: await previewRail.boundingBox(),
      controls: await constructionControls.boundingBox(),
      pageScroll: await page.evaluate(() => window.scrollY),
    };
    await page.evaluate(() => window.scrollTo(0, 600));
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
    const whileMoving = await previewRail.boundingBox();
    expect(before.preview).not.toBeNull();
    expect(whileMoving).not.toBeNull();
    expect(whileMoving!.y).toBeLessThan(before.preview!.y);

    await page.evaluate(() => window.scrollTo(0, 1_000));
    await expect.poll(async () => (await previewRail.boundingBox())?.y).toBe(pinnedPreviewTop);
    const after = {
      preview: await previewRail.boundingBox(),
      controls: await constructionControls.boundingBox(),
      pageScroll: await page.evaluate(() => window.scrollY),
    };
    expect(before.controls).not.toBeNull();
    expect(after.preview!.y).toBe(pinnedPreviewTop);
    expect(after.controls!.y).toBeLessThan(before.controls!.y - 100);
    expect(after.pageScroll).toBeGreaterThan(before.pageScroll);

    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    const [previewAtBottom, workspaceAtBottom] = await Promise.all([
      previewRail.boundingBox(),
      previewWorkspace.boundingBox(),
    ]);
    expect(previewAtBottom).not.toBeNull();
    expect(workspaceAtBottom).not.toBeNull();
    expect(previewAtBottom!.y + previewAtBottom!.height).toBeLessThanOrEqual(
      workspaceAtBottom!.y + workspaceAtBottom!.height + 1,
    );
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.getByRole("button", { name: "Build mode", exact: true }).click();
    await page.getByRole("button", { name: "List", exact: true }).click();
  }
  await page.getByRole("button", { name: "Back to decks", exact: true }).click();
  await openDeckEdit(page, deckTitle);
  const presentationDialog = page.getByRole("dialog", { name: "Edit deck" });
  await expect(presentationDialog).toBeVisible();
  await expect(presentationDialog.locator(".deck-image-card").first()).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(presentationDialog).toBeHidden();
  await page.getByRole("button", { name: new RegExp(`${deckTitle} Commander deck`, "i") }).click();

  await page
    .getByRole("button", { name: /View Fixture Lore.*card details/ })
    .first()
    .click();
  const preview = page.locator("dialog.card-view");
  const entryToken = () => new URL(page.url()).hash.match(/[?&]entry=([0-9a-f-]{36})/i)?.[1] ?? null;
  const firstEntry = entryToken();
  await expect(preview).toHaveAccessibleName("Fixture Lore");
  let releasePrintingResponse!: () => void;
  let markPrintingRequestStarted!: () => void;
  const printingResponseGate = new Promise<void>((resolve) => {
    releasePrintingResponse = resolve;
  });
  const printingRequestStarted = new Promise<void>((resolve) => {
    markPrintingRequestStarted = resolve;
  });
  // Every row is the same card, so stepping reads nothing new; a reload makes the view read again.
  await page.route(/\/api\/cards\/printing-picker\?oracleId=/, async (route) => {
    markPrintingRequestStarted();
    await printingResponseGate;
    await route.continue();
  });
  await page.reload();
  await printingRequestStarted;
  await preview.getByRole("button", { name: "Next card" }).click();
  await expect(preview).toBeVisible();
  await expect(preview).toHaveAttribute("open", "");
  releasePrintingResponse();
  await expect.poll(entryToken).not.toBe(firstEntry);
  await expect(preview).toHaveAccessibleName("Fixture Lore");
  const secondEntry = entryToken();
  await preview.getByRole("button", { name: "Next card" }).click({ clickCount: 3, delay: 50 });
  await expect.poll(entryToken).not.toBe(secondEntry);
  for (let expectedIndex = 6; expectedIndex <= 13; expectedIndex += 1) {
    const startedAt = Date.now();
    const before = entryToken();
    await preview.getByRole("button", { name: "Next card" }).click();
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, 250 - (Date.now() - startedAt))));
    await expect.poll(entryToken).not.toBe(before);
  }
  await page.route(/\/api\/cards\/printing-picker\?oracleId=/, async (route) => {
    const response = await route.fetch();
    const body = await response.text();
    const status = response.status();
    const headers = response.headers();
    await new Promise((resolve) => setTimeout(resolve, 800));
    try {
      await route.fulfill({ status, headers, body });
    } catch {
      // The app intentionally aborts stale route reads after navigation.
    }
  });
  await page.reload();
  await expect(preview).toBeVisible();
  for (let step = 0; step < 3; step += 1) {
    const before = entryToken();
    await preview.getByRole("button", { name: "Next card" }).click();
    await new Promise((resolve) => setTimeout(resolve, 500));
    await expect.poll(entryToken).not.toBe(before);
  }
  await new Promise((resolve) => setTimeout(resolve, 1000));
  expect(new URL(page.url()).hash).toMatch(/\?entry=[0-9a-f-]{36}$/i);
  await expect(preview).toHaveAccessibleName("Fixture Lore");
  // The current TXT contract accepts exact English paper set/collector references.
  // Use the known-text fixture here so this long-deck browser gate exercises the
  // current import and exact-printing paths without relying on the retired CSV
  // fixture's Japanese-printing assumption.
  await expectLoreText(preview);
  // The card's text comes before the facts of the printing.
  expect(
    await preview.evaluate((view) => {
      const rules = view.querySelector(".card-view-rules");
      const facts = view.querySelector(".card-view-facts");
      return Boolean(rules && facts && rules.compareDocumentPosition(facts) & Node.DOCUMENT_POSITION_FOLLOWING);
    }),
  ).toBe(true);
  await expect(preview.getByLabel("Printing languages")).toHaveCount(0);
  await expect(preview.getByLabel("Card finishes")).toHaveCount(0);
  for (const viewport of [
    { width: 1920, height: 1080 },
    { width: 1366, height: 768 },
    { width: 695, height: 808 },
    { width: 390, height: 844 },
    { width: 654, height: 510 },
  ]) {
    await page.setViewportSize(viewport);
    const previewBox = await preview.boundingBox();
    expect(previewBox).not.toBeNull();
    expect(previewBox!.x).toBeGreaterThanOrEqual(0);
    expect(previewBox!.y).toBeGreaterThanOrEqual(0);
    expect(previewBox!.x + previewBox!.width).toBeLessThanOrEqual(viewport.width);
    expect(previewBox!.y + previewBox!.height).toBeLessThanOrEqual(viewport.height);
    if ((viewport.width === 695 && viewport.height === 808) || (viewport.width === 654 && viewport.height === 510)) {
      // The picture starts at the top of the view and leaves room for the card's text.
      const artBox = await preview.locator(".card-view-art").boundingBox();
      expect(artBox).not.toBeNull();
      expect(artBox!.height).toBeLessThanOrEqual(0.52 * viewport.height + 13);
      expect(artBox!.x).toBeGreaterThanOrEqual(previewBox!.x);
      expect(artBox!.x + artBox!.width).toBeLessThanOrEqual(previewBox!.x + previewBox!.width);
      await expectOneFactualScroller(preview);
    }
  }
});

test("Decks presentation editor renames and sets artwork without navigating, and delete is accessible @mobile", async ({
  page,
}, testInfo) => {
  await page.route("**/api/images/**", (route) =>
    route.fulfill({
      status: 200,
      contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="420"><rect width="300" height="420" fill="#244236"/></svg>',
    }),
  );
  await page.goto("/#decks");
  await expect(page.locator(".service-state")).toHaveClass(/service-state--available/);
  const deckTitle = deckFixtureTitle("presentation", testInfo.project.name);
  const source = "// COMMANDER\n1 Fixture Lore (LORE) L01";
  const transfer = await page.evaluateHandle(
    ({ content, title }) => {
      const data = new DataTransfer();
      data.items.add(new File([content], `${title}.txt`, { type: "text/plain" }));
      return data;
    },
    { content: source, title: deckTitle },
  );
  await page.locator(".topbar").dispatchEvent("dragover", { dataTransfer: transfer });
  await expect(page.locator(".deck-file-global-drop")).toBeVisible();
  await page.locator(".deck-file-global-drop").dispatchEvent("drop", { dataTransfer: transfer });
  const importDialog = page.getByRole("dialog", { name: "Import a deck" });
  await expect(importDialog).toBeVisible();
  await importDialog.getByRole("button", { name: "Create deck" }).click();
  await expect(page.getByRole("heading", { name: deckTitle, exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Back to decks", exact: true }).click();
  const libraryControls = page.locator(".deck-library-controls");
  await expect(libraryControls.getByRole("searchbox", { name: "Search", exact: true })).toBeVisible();
  await expect(libraryControls.getByRole("combobox", { name: "Sort", exact: true })).toBeVisible();
  await expect(libraryControls.getByText("Commander colors", { exact: true })).toHaveCount(0);
  if (testInfo.project.name === "chromium-desktop") {
    expect(
      await libraryControls.evaluate((element) => getComputedStyle(element).gridTemplateColumns.split(" ").length),
      "the two filters fill the row",
    ).toBe(2);
  }

  // The edit control opens the presentation dialog without navigating into the deck.
  await openDeckEdit(page, deckTitle);
  const dialog = page.getByRole("dialog", { name: "Edit deck" });
  await expect(dialog).toBeVisible();
  expect(new URL(page.url()).hash).toBe("#decks");
  const nameInput = dialog.getByRole("textbox", { name: "Name", exact: true });
  await expect(nameInput).toBeFocused();
  await expect(nameInput).toHaveValue(deckTitle);
  // The deck's exact printings are inline in the same sheet, under the tile
  // preview, name and search controls. The grid is the one scroll region.
  const grid = dialog.locator(".deck-image-grid");
  await expect(grid.getByRole("button").first()).toBeVisible();
  await expect(grid).toHaveCSS("overflow-y", "auto");
  await expect(dialog.locator(".deck-image-preview")).toBeVisible();
  await expect(dialog.locator(".deck-image-actions button", { hasText: "Cancel" })).toBeAttached();
  await expect(dialog.locator(".deck-image-actions button", { hasText: "Save" })).toBeAttached();
  const overflow = await page.evaluate(() => ({
    width: document.documentElement.clientWidth,
    scrollWidth: document.documentElement.scrollWidth,
  }));
  expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.width);

  // The dialog stays bounded inside the viewport on a compact desktop size.
  const dialogBox = await dialog.boundingBox();
  const viewport = page.viewportSize();
  expect(dialogBox).not.toBeNull();
  expect(viewport).not.toBeNull();
  expect(dialogBox!.width).toBeLessThanOrEqual(viewport!.width);
  expect(dialogBox!.height).toBeLessThanOrEqual(viewport!.height);

  // Combined save: rename and keep the exact in-deck art.
  await nameInput.fill(`${deckTitle}-renamed`);
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(dialog).toBeHidden();
  await expect(
    page.getByRole("button", { name: new RegExp(`${deckTitle}-renamed Commander deck`, "i") }),
  ).toBeVisible();

  // Cancel restores focus to the originating edit control.
  const renamedEditButton = deckMenuTrigger(page, `${deckTitle}-renamed`);
  await openDeckEdit(page, `${deckTitle}-renamed`);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "Edit deck" })).toBeHidden();
  await expect(renamedEditButton).toBeFocused();

  // The dedicated page keeps an accessible permanent-delete control.
  await page.getByRole("button", { name: new RegExp(`${deckTitle}-renamed Commander deck`, "i") }).click();
  await expect(await openDeckAction(page, "Delete")).toBeVisible();
});

async function touchScrollGesture(page: Page, x: number, y: number, yDistance: number) {
  const client = await page.context().newCDPSession(page);
  // A genuine touch swipe: press, drag the finger, release. CDP synthesizes the
  // same touch events the browser would emit for a real finger on the mobile
  // device, so the scroll is exercised through real input rather than a
  // programmatic scrollTop/scrollIntoViewIfNeeded shortcut.
  const steps = 16;
  const touchPoint = (fingerY: number) => ({
    x,
    y: fingerY,
    radiusX: 6,
    radiusY: 6,
    force: 1,
    id: 1,
  });
  await client.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [touchPoint(y)],
  });
  for (let index = 1; index <= steps; index += 1) {
    await client.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [touchPoint(y + (yDistance * index) / steps)],
    });
  }
  await client.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
}

// Mock the guarded local image route so artwork tiles render without the network.
async function mockDeckArtImages(page: Page) {
  await page.route("**/api/images/**", (route) =>
    route.fulfill({
      status: 200,
      contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="420"><rect width="300" height="420" fill="#244236"/></svg>',
    }),
  );
}

const TXT_PRINTING_REFERENCES: Record<string, { setCode: string; collectorNumber: string; language: "en" | "ja" }> = {
  "20000000-0000-4000-8000-000000000001": { setCode: "TST", collectorNumber: "001★", language: "ja" },
  "20000000-0000-4000-8000-000000000002": { setCode: "TST", collectorNumber: "002a", language: "en" },
  "30000000-0000-4000-8000-000000000001": { setCode: "ART", collectorNumber: "A01", language: "en" },
  "30000000-0000-4000-8000-000000000002": { setCode: "ART", collectorNumber: "A02", language: "en" },
  "30000000-0000-4000-8000-000000000003": { setCode: "ART", collectorNumber: "A03", language: "en" },
  "30000000-0000-4000-8000-000000000004": { setCode: "ART", collectorNumber: "A04", language: "en" },
  "30000000-0000-4000-8000-000000000005": { setCode: "ART", collectorNumber: "A05", language: "en" },
  "30000000-0000-4000-8000-000000000006": { setCode: "ART", collectorNumber: "A06", language: "en" },
  "30000000-0000-4000-8000-000000000007": { setCode: "ART", collectorNumber: "A07", language: "en" },
  "30000000-0000-4000-8000-000000000008": { setCode: "ART", collectorNumber: "A08", language: "en" },
  "30000000-0000-4000-8000-000000000009": { setCode: "ART", collectorNumber: "A09", language: "en" },
  "30000000-0000-4000-8000-000000000010": { setCode: "ART", collectorNumber: "A10", language: "en" },
  "30000000-0000-4000-8000-000000000011": { setCode: "LORE", collectorNumber: "L01", language: "en" },
  "30000000-0000-4000-8000-000000000012": { setCode: "TNG", collectorNumber: "T01", language: "en" },
  "30000000-0000-4000-8000-000000000013": { setCode: "TNG", collectorNumber: "T01", language: "ja" },
  "30000000-0000-4000-8000-000000000014": { setCode: "HSH", collectorNumber: "H01", language: "en" },
  "30000000-0000-4000-8000-000000000015": { setCode: "HSH", collectorNumber: "H01", language: "ja" },
};

async function importDeckRows(page: Page, title: string, rows: Array<[string, string]>) {
  await page.goto("/#decks");
  await expect(page.locator(".service-state")).toHaveClass(/service-state--available/);
  const source = rows
    .map(([name, printingId]) => {
      const reference = TXT_PRINTING_REFERENCES[printingId];
      return reference?.language === "en"
        ? `1 ${name} (${reference.setCode}) ${reference.collectorNumber}`
        : `1 ${name}`;
    })
    .join("\n");
  const transfer = await page.evaluateHandle(
    ({ content, name }) => {
      const data = new DataTransfer();
      data.items.add(new File([content], `${name}.txt`, { type: "text/plain" }));
      return data;
    },
    { content: source, name: title },
  );
  await page.locator(".topbar").dispatchEvent("dragover", { dataTransfer: transfer });
  await page.locator(".deck-file-global-drop").dispatchEvent("drop", { dataTransfer: transfer });
  const importDialog = page.getByRole("dialog", { name: "Import a deck" });
  await expect(
    importDialog.getByText(
      new RegExp(
        `${rows.length} ${rows.length === 1 ? "row" : "rows"} · ${rows.length} ${rows.length === 1 ? "copy" : "copies"}`,
      ),
    ),
  ).toBeVisible();
  await importDialog.getByRole("button", { name: "Create deck" }).click();
  await expect(page.getByRole("heading", { name: title, exact: true })).toBeVisible();

  // A set-less non-English line stores the Cards-tab default printing (D110), so
  // guarded fixture writes correct those rows to the exact fixture printing.
  for (const [name, printingId] of rows) {
    const reference = TXT_PRINTING_REFERENCES[printingId];
    if (!reference || reference.language === "en") continue;
    await assignDeckPrintingForTest(page, name, printingId);
  }
}

async function assignDeckPrintingForTest(page: Page, name: string, printingId: string, existingIds?: string[]) {
  await expect(page.locator("[data-save-state]")).toHaveAttribute("data-save-state", "idle");
  const deckId = await page.evaluate(() => location.hash.split("/")[1] ?? "");
  const { document } = (await (await page.request.get(`/api/decks/${deckId}`)).json()) as {
    document: DeckDocument;
  };
  // A set-less import row must carry the D110 default printing, not "unlocked",
  // before this fixture write corrects it.
  const entry = document.version.entries.find(
    (candidate) =>
      candidate.name === name &&
      !existingIds?.includes(candidate.entryId) &&
      (existingIds !== undefined || candidate.printing.state === "printing"),
  );
  expect(entry).toBeDefined();
  if (entry!.printing.state === "printing" && entry!.printing.printingId === printingId) return;
  // Isolated artwork-fixture setup, not a product editing action.
  entry!.printing = {
    state: "printing",
    printingId: printingIdSchema.parse(printingId),
    finish: { state: "exact", value: "nonfoil" },
  };
  const health = await (await page.request.get("/api/health")).json();
  const saved = await page.request.post(`/api/decks/${deckId}/versions`, {
    headers: { Origin: "http://127.0.0.1:4311", "x-mtg-tool-write-token": health.writeToken },
    data: { document, expectedActiveVersionId: document.version.versionId },
  });
  expect(saved.ok()).toBe(true);
  await page.reload();
  await expect(page.getByRole("heading", { name: document.version.title, exact: true })).toBeVisible();
}

// Build an artwork fixture through the current construction workspace; repeated
// names are saved as separate fixture entries so the chooser keeps both printings.
async function importArtworkDeck(page: Page, title: string, rows: Array<[string, string]>) {
  await page.goto("/#decks");
  await expect(page.locator(".service-state")).toHaveClass(/service-state--available/);
  await page.getByRole("button", { name: "Create new deck", exact: true }).click();
  const createDialog = page.getByRole("dialog", { name: "Create New Deck" });
  await createDialog.getByRole("textbox", { name: "Deck name" }).fill(title);
  await createDialog.getByRole("button", { name: "Create", exact: true }).click();
  await expect(page.getByRole("heading", { name: title, exact: true })).toBeVisible();

  for (const [name, printingId] of rows) {
    await openEditableList(page);
    const matchingRows = page.locator(".deck-entry-row").filter({ hasText: name });
    const before = await matchingRows.count();
    const deckId = await page.evaluate(() => location.hash.split("/")[1] ?? "");
    const { document } = (await (await page.request.get(`/api/decks/${deckId}`)).json()) as { document: DeckDocument };
    const existingIds = document.version.entries.map((entry) => entry.entryId);
    if (before === 0) {
      const constructionSearch = page.getByRole("searchbox", { name: "Search cards to add" });
      await constructionSearch.fill(name);
      const result = page
        .getByRole("group", { name: "Card search results" })
        .getByRole("button", { name, exact: true })
        .first();
      await expect(result).toBeVisible();
      await result.click();
      await expect(matchingRows).toHaveCount(1);
      await assignDeckPrintingForTest(page, name, printingId, existingIds);
      continue;
    }
    // Search adds now raise the existing row (#1828), so save a second row as fixture data.
    const sibling = document.version.entries.find((entry) => entry.name === name)!;
    const health = await (await page.request.get("/api/health")).json();
    const saved = await page.request.post(`/api/decks/${deckId}/versions`, {
      headers: { Origin: "http://127.0.0.1:4311", "x-mtg-tool-write-token": health.writeToken },
      data: {
        expectedActiveVersionId: document.version.versionId,
        document: {
          ...document,
          version: {
            ...document.version,
            entries: [
              ...document.version.entries,
              {
                entryId: randomUUID(),
                board: "mainboard",
                name,
                quantity: 1,
                identity: sibling.identity,
                printing: {
                  state: "printing",
                  printingId: printingIdSchema.parse(printingId),
                  finish: { state: "exact", value: "nonfoil" },
                },
              },
            ],
          },
        },
      },
    });
    expect(saved.ok(), await saved.text()).toBe(true);
    await page.reload();
    await expect(page.getByRole("heading", { name: title, exact: true })).toBeVisible();
    await expect(matchingRows).toHaveCount(before + 1);
  }
  const allDecks = page.getByRole("button", { name: "Back to decks", exact: true });
  await allDecks.click();
  return deckMenuTrigger(page, title);
}

test("B.6.2 deck rows edit quantities and the expanded printing sheet stays usable @mobile", async ({
  page,
}, testInfo) => {
  await mockDeckArtImages(page);
  // This walkthrough edits the Japanese copy's finishes, so the picker must list it.
  await page.addInitScript(() => window.localStorage.setItem("mtg-tool.printing-languages.v1", "on"));
  const deckTitle = deckFixtureTitle("construction", testInfo.project.name);
  await page.goto("/#decks");
  await expect(page.locator(".service-state")).toHaveClass(/service-state--available/);
  const transfer = await page.evaluateHandle(
    ({ title }) => {
      const data = new DataTransfer();
      data.items.add(new File(["1 Fixture Dawn // Fixture Dusk"], `${title}.txt`, { type: "text/plain" }));
      return data;
    },
    { title: deckTitle },
  );
  await page.locator(".topbar").dispatchEvent("dragover", { dataTransfer: transfer });
  await page.locator(".deck-file-global-drop").dispatchEvent("drop", { dataTransfer: transfer });
  const importDialog = page.getByRole("dialog", { name: "Import a deck" });
  await expect(importDialog.getByRole("status")).toContainText("1 row · 1 copy · 1 matched");
  await importDialog.getByRole("button", { name: "Create deck" }).click();
  await expect(page.getByRole("heading", { name: deckTitle, exact: true })).toBeVisible();

  await openEditableList(page);
  const row = page.locator('.deck-board[aria-label="Mainboard"] .deck-entry-row');
  await expect(row).toHaveCount(1);
  await revealRowControls(row.first());
  await row.getByRole("button", { name: "Increase Fixture Dawn // Fixture Dusk quantity" }).click();
  await expect(row.locator(".deck-entry-live-quantity")).toHaveText("2");
  await expect(page.getByRole("button", { name: "Undo deck change" })).toBeEnabled();
  await page.getByRole("button", { name: "Undo deck change" }).click();
  await expect(row.locator(".deck-entry-live-quantity")).toHaveText("1");
  await expect(page.getByRole("button", { name: "Redo deck change" })).toBeEnabled();
  await page.getByRole("button", { name: "Redo deck change" }).click();
  await expect(row.locator(".deck-entry-live-quantity")).toHaveText("2");
  // Undo/Redo use the debounced draft too; wait for its single saved batch.
  await expect(page.locator("[data-save-state]")).toHaveAttribute("data-save-state", "idle");
  const deckId = new URL(page.url()).hash.split("/")[1];
  const saved = await (await page.request.get(`/api/decks/${deckId}`)).json();
  expect(saved.document.version.entries[0].quantity).toBe(2);
  expect(saved.document.version.revision).toBeGreaterThan(1);
  await expect(page.locator("#deck-version-history option")).toHaveCount(saved.document.version.revision);
  await revealRowControls(row.first());
  await row.getByRole("button", { name: "Decrease Fixture Dawn // Fixture Dusk quantity" }).click();
  await expect(row.locator(".deck-entry-live-quantity")).toHaveText("1");
  const preview = page.locator("dialog.card-view");
  await row.locator(".deck-entry-thumbnail-button").click();
  await expect(preview).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(preview).toBeHidden();
  await row.locator(".deck-entry-thumbnail-button").click();
  await expect(preview).toBeVisible();
  await expect(preview.getByRole("button", { name: "Remove", exact: true })).toBeVisible();
  await expect(preview.locator(".card-view-tile")).toHaveCount(2);
  await preview.getByRole("button", { name: "Commander", exact: true }).click();
  const commanderRow = page.locator('.deck-board[aria-label="Commander"] .deck-entry-row');
  await expect(commanderRow).toHaveCount(1);
  await expect(commanderRow).toHaveClass(/deck-entry-row--commander/);
  await expect(commanderRow.getByRole("button", { name: /quantity/ })).toHaveCount(0);
  // The helper's Save timer may still be writing the move above; a write in flight ignores the next edit.
  await expect(page.locator("[data-save-state]")).toHaveAttribute("data-save-state", "idle");
  await preview.getByRole("button", { name: "Mainboard", exact: true }).click();
  const mainboardRow = page.locator('.deck-board[aria-label="Mainboard"] .deck-entry-row');
  await expect(mainboardRow).toHaveCount(1);
  await preview.getByRole("button", { name: "Increase Fixture Dawn // Fixture Dusk quantity" }).click();
  await expect(mainboardRow.locator(".deck-entry-live-quantity")).toHaveText("2");
  await preview.getByRole("button", { name: "Decrease Fixture Dawn // Fixture Dusk quantity" }).click();
  await expect(mainboardRow.locator(".deck-entry-live-quantity")).toHaveText("1");
  await expect(page.locator("[data-save-state]")).toHaveAttribute("data-save-state", "idle");

  expect(await preview.evaluate((element) => element.scrollWidth)).toBeLessThanOrEqual(
    await preview.evaluate((element) => element.clientWidth),
  );
  await page.keyboard.press("Escape");
  await expect(preview).toBeHidden();
  const sheet = page.getByRole("dialog", { name: "Change printing" });
  const openPrintings = async () => {
    await mainboardRow.click({ button: "right" });
    await page
      .getByRole("menu", { name: "Fixture Dawn // Fixture Dusk actions" })
      .getByRole("menuitem", { name: "Change printing…" })
      .click();
    await expect(sheet).toBeVisible();
  };
  await openPrintings();
  await expect(
    sheet.locator(".deck-printing-sheet-card").first().locator(".deck-printing-sheet-finish strong").first(),
  ).toHaveText("Regular");
  await expect(sheet.getByRole("button", { name: /^(Regular|Foil|Etched|Use .*|.* · Current)$/ })).toHaveCount(0);
  const box = await sheet.boundingBox();
  const viewport = page.viewportSize();
  expect(box).not.toBeNull();
  expect(viewport).not.toBeNull();
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.y).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width).toBeLessThanOrEqual(viewport!.width + 1);
  expect(box!.y + box!.height).toBeLessThanOrEqual(viewport!.height + 1);
  await sheet.getByRole("button", { name: "Close printing choices" }).click();
  await expect(sheet).toBeHidden();
  await openPrintings();
  const otherPrinting = sheet
    .locator('.deck-printing-sheet-card:not([data-printing-id="20000000-0000-4000-8000-000000000001"])')
    .first();
  await expect(otherPrinting).toBeVisible();
  // The displayed (current) printing already holds the deck's one unassigned copy, so it starts at 1.
  await expect(otherPrinting.getByRole("textbox", { name: /Regular .* quantity/ })).toHaveValue("1");
  await otherPrinting.getByRole("button", { name: /Increase Regular .* quantity/ }).click();
  await expect(otherPrinting.getByRole("textbox", { name: /Regular .* quantity/ })).toHaveValue("2");
  await expect(mainboardRow).toHaveCount(1);
  const originalPrinting = sheet.locator('[data-printing-id="20000000-0000-4000-8000-000000000001"]');
  await originalPrinting.getByRole("button", { name: /Increase Foil .* quantity/ }).click();
  await expect(originalPrinting.getByRole("textbox", { name: /Foil .* quantity/ })).toHaveValue("1");
  await expect(mainboardRow).toHaveCount(1);
  await expect(sheet).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(sheet).toBeHidden();
  await expect(mainboardRow).toHaveCount(2);
  await expect(preview).toBeHidden();
  await expect(page.locator("[data-save-state]")).toHaveAttribute("data-save-state", "idle");
  const rowQuantity = () =>
    row
      .locator(".deck-entry-live-quantity")
      .evaluateAll((nodes) => nodes.reduce((sum, node) => sum + Number(node.textContent ?? 0), 0));
  await expect.poll(rowQuantity).toBe(3);
  for (let remaining = 3; remaining > 0; remaining -= 1) {
    await revealRowControls(row.first());
    await row.first().getByRole("button", { name: "Decrease Fixture Dawn // Fixture Dusk quantity" }).click();
    await expect.poll(rowQuantity).toBe(remaining - 1);
  }
  await expect(row).toHaveCount(0);
  const documentSize = await page.evaluate(() => ({
    clientWidth: document.documentElement.clientWidth,
    scrollWidth: document.documentElement.scrollWidth,
  }));
  expect(documentSize.scrollWidth).toBeLessThanOrEqual(documentSize.clientWidth);

  await expect(page.getByRole("heading", { name: deckTitle, exact: true })).toBeVisible();
});

test("Deck image editor uses the ManaBox sheet order across viewports and returns focus on Escape @mobile", async ({
  page,
}, testInfo) => {
  await mockDeckArtImages(page);
  // Fixture Art 10 has a normal scan but no small scan in the isolated catalog.
  // The stub still 404s that size so requesting it would render a broken tile.
  await page.route("**/api/images/30000000-0000-4000-8000-000000000010/-1/small", (route) =>
    route.fulfill({ status: 404, body: "missing" }),
  );
  const deckTitle = deckFixtureTitle("art", testInfo.project.name);
  // Ten distinct single-faced exact printings give ten distinct {printingId, faceIndex}
  // artwork choices (no identity is duplicated merely to create visual volume).
  const rows = Array.from({ length: 10 }, (_, index) => {
    const number = String(index + 1).padStart(2, "0");
    return [`Fixture Art ${number}`, `30000000-0000-4000-8000-0000000000${number}`] as [string, string];
  });
  const editButton = await importArtworkDeck(page, deckTitle, rows);

  for (const viewport of [
    { width: 1920, height: 1080 },
    { width: 1366, height: 768 },
    { width: 654, height: 510 },
    { width: 390, height: 844 },
  ]) {
    await page.setViewportSize(viewport);
    await openDeckEdit(page, deckTitle);
    const dialog = page.getByRole("dialog", { name: "Edit deck" });
    await expect(dialog).toBeVisible();
    await expect(dialog).toHaveClass(/deck-image-sheet/);
    expect(await page.evaluate(() => document.documentElement.style.overflow)).toBe("hidden");

    // ManaBox order: the deck tile preview, the name field, search + Versions,
    // the deck-only grid, then Cancel/Save at the bottom right.
    const preview = dialog.locator(".deck-image-preview");
    await expect(preview).toBeVisible();
    await expect(preview.getByText(deckTitle, { exact: true })).toBeVisible();
    await expect(preview.getByText("Commander", { exact: true })).toBeVisible();
    await expect(preview.locator(".commander-colors")).toBeVisible();
    await expect(preview.getByRole("button", { name: "Remove image" })).toBeEnabled();
    const nameInput = dialog.getByRole("textbox", { name: "Name", exact: true });
    await expect(nameInput).toBeFocused();
    await expect(nameInput).toHaveValue(deckTitle);
    const search = dialog.getByLabel("Search cards");
    await expect(search).toBeVisible();
    await expect(dialog.getByRole("switch", { name: "Versions" })).toBeVisible();

    const grid = dialog.locator(".deck-image-grid");
    await expect(grid).toBeVisible();
    expect(
      await grid.evaluate((element) => getComputedStyle(element).gridTemplateColumns.split(" ").length),
      "the deck cards stay in three columns",
    ).toBe(3);
    await expect(grid.getByRole("button")).toHaveCount(10);
    await expect(grid.locator('button[aria-pressed="true"]')).toHaveCount(1);
    // The normal-only face stays a real scan instead of a broken small request.
    const normalOnlyArt = grid.locator(".deck-image-card").filter({ hasText: "Fixture Art 10" });
    await expect(normalOnlyArt.locator("img")).toHaveAttribute(
      "src",
      "/api/images/30000000-0000-4000-8000-000000000010/-1/normal",
    );
    expect(
      await dialog.evaluate((element) => {
        const following = (left: Element | null, right: Element | null) =>
          Boolean(left && right && left.compareDocumentPosition(right) & Node.DOCUMENT_POSITION_FOLLOWING);
        const name = [...element.querySelectorAll("label")].find((node) => node.textContent?.trim() === "Name");
        return following(name ?? null, element.querySelector(".deck-image-search"));
      }),
      "the name field precedes the card search",
    ).toBe(true);
    expect(
      await dialog.evaluate((element) => {
        const following = (left: Element | null, right: Element | null) =>
          Boolean(left && right && left.compareDocumentPosition(right) & Node.DOCUMENT_POSITION_FOLLOWING);
        return following(element.querySelector(".deck-image-search"), element.querySelector(".deck-image-grid"));
      }),
    ).toBe(true);
    expect(
      await dialog.evaluate((element) => {
        const following = (left: Element | null, right: Element | null) =>
          Boolean(left && right && left.compareDocumentPosition(right) & Node.DOCUMENT_POSITION_FOLLOWING);
        return following(element.querySelector(".deck-image-grid"), element.querySelector(".deck-image-actions"));
      }),
    ).toBe(true);

    // Cancel and Save share the bottom-right action row.
    const actions = dialog.locator(".deck-image-actions");
    const cancelBox = await actions.getByRole("button", { name: "Cancel" }).boundingBox();
    const saveBox = await actions.getByRole("button", { name: "Save", exact: true }).boundingBox();
    expect(cancelBox).not.toBeNull();
    expect(saveBox).not.toBeNull();
    expect(cancelBox!.x).toBeLessThan(saveBox!.x);
    expect(Math.abs(cancelBox!.y - saveBox!.y)).toBeLessThanOrEqual(3);
    await expect(actions).toHaveCSS("justify-content", "flex-end");

    const dialogBox = await dialog.boundingBox();
    const viewportSize = page.viewportSize();
    expect(dialogBox).not.toBeNull();
    expect(viewportSize).not.toBeNull();
    expect(dialogBox!.width).toBeLessThanOrEqual(viewportSize!.width);
    expect(dialogBox!.height).toBeLessThanOrEqual(viewportSize!.height);
    const overflow = await page.evaluate(() => ({
      width: document.documentElement.clientWidth,
      scrollWidth: document.documentElement.scrollWidth,
    }));
    expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.width);

    // Keyboard: Enter selects a focused card; Escape cancels the whole sheet.
    const second = grid.getByRole("button").nth(1);
    await second.focus();
    await page.keyboard.press("Enter");
    await expect(second).toHaveAttribute("aria-pressed", "true");
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(editButton).toBeFocused();
    expect(await page.evaluate(() => document.documentElement.style.overflow)).not.toBe("hidden");
  }

  for (const viewport of [
    { width: 1280, height: 800 },
    { width: 390, height: 844 },
  ]) {
    await page.setViewportSize(viewport);
    await openDeckEdit(page, deckTitle);
    const dialog = page.getByRole("dialog", { name: "Edit deck" });
    await expect(dialog).toBeVisible();
    const results = await new AxeBuilder({ page }).include(".deck-image-sheet").analyze();
    const blocking = results.violations.filter(
      (violation) => violation.impact === "critical" || violation.impact === "serious",
    );
    expect(blocking, blocking.map((violation) => `${violation.id}: ${violation.help}`).join("\n")).toEqual([]);
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(dialog).toBeHidden();
  }
});

test("Deck image editor filters only the exact printings present in the deck", async ({ page }, testInfo) => {
  await mockDeckArtImages(page);
  const deckTitle = deckFixtureTitle("filter", testInfo.project.name);
  // Two exact printings share one displayed name (a language pair); the other
  // deck cards have their own names. "Fixture Extra" exists in the isolated
  // catalog as a token but is deliberately NOT in this deck.
  await importArtworkDeck(page, deckTitle, [
    ["Fixture Art 01", "30000000-0000-4000-8000-000000000001"],
    ["Fixture Art 02", "30000000-0000-4000-8000-000000000002"],
    ["Fixture Tongue", "30000000-0000-4000-8000-000000000012"],
    ["Fixture Tongue", "30000000-0000-4000-8000-000000000013"],
  ]);
  await openDeckEdit(page, deckTitle);
  const dialog = page.getByRole("dialog", { name: "Edit deck" });
  const search = dialog.getByLabel("Search cards");
  const grid = dialog.locator(".deck-image-grid");

  // A blank query shows one art choice per card name until Versions is on.
  await expect(grid.getByRole("button")).toHaveCount(3);
  await expect(dialog.locator(".deck-image-no-match")).toHaveCount(0);

  // Partial, case-variant, and trimmed searches filter the eligible names.
  await search.fill("art 02");
  await expect(grid.getByRole("button")).toHaveCount(1);
  await expect(grid.getByRole("button").first()).toContainText("Fixture Art 02");

  await search.fill("  FiXtUrE tOnGuE  ");
  await expect(grid.getByRole("button")).toHaveCount(1);

  // Versions reveals the other exact in-deck printing of the same card name.
  await dialog.getByRole("switch", { name: "Versions" }).check();
  await expect(grid.getByRole("button")).toHaveCount(2);
  await expect(grid.getByRole("button").nth(0)).toContainText("TNG T01");
  await expect(grid.getByRole("button").nth(1)).toContainText("TNG T01");
  await expect(grid.getByRole("button").nth(0)).toContainText("EN");
  await expect(grid.getByRole("button").nth(1)).toContainText("JA");

  // No match: truthful copy carrying the user's own text, and nothing invented.
  await search.fill("Pietra, Crafter of Clowns");
  await expect(grid.getByRole("button")).toHaveCount(0);
  const noMatch = dialog.locator(".deck-image-no-match");
  await expect(noMatch).toBeVisible();
  await expect(noMatch).toHaveText(
    "The card “Pietra, Crafter of Clowns” is not present in this deck. Enter the name of a card in this deck, or clear the search to choose from the existing printings.",
  );
  // A catalog-only card is not reachable through this filter.
  await search.fill("Fixture Extra");
  await expect(grid.getByRole("button")).toHaveCount(0);
  await expect(noMatch).toContainText("Fixture Extra");

  // Clearing restores every eligible exact printing and keeps one selection.
  await search.fill("");
  await expect(grid.getByRole("button")).toHaveCount(4);
  await expect(grid.locator('button[aria-pressed="true"]')).toHaveCount(1);
});

test("Deck image editor saves the exact printing and face with one atomic mutation and Cancel discards", async ({
  page,
}, testInfo) => {
  await mockDeckArtImages(page);
  const deckTitle = deckFixtureTitle("identity", testInfo.project.name);
  await importArtworkDeck(page, deckTitle, [
    ["Fixture Tongue", "30000000-0000-4000-8000-000000000012"],
    ["Fixture Tongue", "30000000-0000-4000-8000-000000000013"],
  ]);

  let presentationSaves = 0;
  let savedBody = "";
  await page.route("**/api/decks/*/presentation", (route) => {
    if (route.request().method() === "PUT") {
      presentationSaves += 1;
      savedBody = route.request().postData() ?? "";
    }
    return route.continue();
  });

  await openDeckEdit(page, deckTitle);
  let dialog = page.getByRole("dialog", { name: "Edit deck" });
  await expect(dialog).toBeVisible();
  let grid = dialog.locator(".deck-image-grid");
  // Versions off: one art choice for the one card name.
  await expect(grid.getByRole("button")).toHaveCount(1);
  await dialog.getByRole("switch", { name: "Versions" }).check();
  await expect(grid.getByRole("button")).toHaveCount(2);
  // Two rows share the displayed name; the identity is the printing UUID, not the name.
  await expect(grid.locator('button[aria-pressed="true"]')).toHaveCount(1);
  const japanese = grid.getByRole("button").filter({ hasText: "JA" });
  await japanese.click();
  await expect(japanese).toHaveAttribute("aria-pressed", "true");
  expect(presentationSaves).toBe(0);

  // Cancel discards the pending choice and writes nothing.
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(dialog).toBeHidden();
  expect(presentationSaves).toBe(0);

  // The persisted artwork is still the English exact printing.
  await openDeckEdit(page, deckTitle);
  dialog = page.getByRole("dialog", { name: "Edit deck" });
  grid = dialog.locator(".deck-image-grid");
  await expect(dialog.locator(".deck-image-preview img")).toHaveAttribute(
    "src",
    /30000000-0000-4000-8000-000000000012/,
  );
  await dialog.getByRole("switch", { name: "Versions" }).check();
  await grid.getByRole("button").filter({ hasText: "JA" }).click();

  // The single Save persists the exact {printingId, faceIndex}.
  await dialog.getByRole("button", { name: "Save", exact: true }).click();
  await expect(dialog).toBeHidden();
  expect(presentationSaves).toBe(1);
  const parsed = JSON.parse(savedBody) as { title: string; artwork: { printingId: string; faceIndex: number } };
  expect(parsed.artwork).toEqual({ printingId: "30000000-0000-4000-8000-000000000013", faceIndex: -1 });
  expect(parsed.title).toBe(deckTitle);

  // Reopening shows the same exact identity as the pending selection.
  await openDeckEdit(page, deckTitle);
  dialog = page.getByRole("dialog", { name: "Edit deck" });
  await expect(dialog.locator(".deck-image-preview img")).toHaveAttribute(
    "src",
    /30000000-0000-4000-8000-000000000013/,
  );
  await dialog.getByRole("switch", { name: "Versions" }).check();
  await expect(dialog.locator('.deck-image-grid button[aria-pressed="true"]')).toHaveCount(1);

  // Removing the image previews the blank tile and saves a null artwork reference.
  await dialog.getByRole("button", { name: "Remove image" }).click();
  await expect(dialog.locator(".deck-image-preview")).toContainText("No image");
  // The disabled Remove control hands focus to the first remaining art choice.
  await expect(grid.getByRole("button").first()).toBeFocused();
  expect(await page.evaluate(() => document.activeElement !== document.body)).toBe(true);
  await dialog.getByRole("button", { name: "Save", exact: true }).click();
  await expect(dialog).toBeHidden();
  expect(presentationSaves).toBe(2);
  expect((JSON.parse(savedBody) as { artwork: unknown }).artwork).toBeNull();
  const tile = page.getByRole("button", { name: new RegExp(`${deckTitle} Commander deck`, "i") });
  await expect(tile.locator(".deck-tile-art")).toHaveCount(0);
});

test("Decks expanded view shows unresolved text and source for a legacy pre-v7 printing", async ({
  page,
}, testInfo) => {
  await page.route("**/api/images/**", (route) =>
    route.fulfill({
      status: 200,
      contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="420"><rect width="300" height="420" fill="#244236"/></svg>',
    }),
  );
  await page.goto("/#decks");
  const deckTitle = deckFixtureTitle("legacy", testInfo.project.name);
  const source = "// COMMANDER\n1 Fixture Dawn // Fixture Dusk (TST) 002a";
  const transfer = await page.evaluateHandle(
    ({ content, title }) => {
      const data = new DataTransfer();
      data.items.add(new File([content], `${title}.txt`, { type: "text/plain" }));
      return data;
    },
    { content: source, title: deckTitle },
  );
  await page.locator(".topbar").dispatchEvent("dragover", { dataTransfer: transfer });
  await page.locator(".deck-file-global-drop").dispatchEvent("drop", { dataTransfer: transfer });
  const importDialog = page.getByRole("dialog", { name: "Import a deck" });
  await expect(importDialog.getByRole("button", { name: "Create deck" })).toBeVisible();
  await importDialog.getByRole("button", { name: "Create deck" }).click();
  await expect(page.getByRole("heading", { name: deckTitle, exact: true })).toBeVisible();
  await page
    .getByRole("button", { name: /View Fixture Dawn.*card details/ })
    .first()
    .click();
  const preview = page.locator("dialog.card-view");
  const rules = preview.getByRole("region", { name: "Rules text" });
  await expect(rules).toContainText("Synthetic fixture text.");
  await expect(rules).toContainText("Synthetic reverse-face fixture text.");
  // The printing's own words are unknown here; the view shows the rules text and says nothing about the gap.
  await expect(preview).not.toContainText("Unresolved");
  await expect(preview).not.toContainText("Snapshot");
});

/** The rules region holds the whole oracle and flavor text of Fixture Lore and no labels or sources. */
async function expectLoreText(view: Locator) {
  const rules = view.getByRole("region", { name: "Rules text" });
  for (let line = 1; line <= 10; line += 1) {
    const number = String(line).padStart(2, "0");
    await expect(rules).toContainText(`Fixture oracle line ${number}.`);
    await expect(rules).toContainText(`Fixture flavor line ${number}.`);
  }
  await expect(view).not.toContainText("Snapshot");
  await expect(view).not.toContainText("Oracle");
}

// ---------------------------------------------------------------------------
// DS-REG-04-F3 evidence helpers
// ---------------------------------------------------------------------------

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

// Deterministic offline: only the isolated loopback app and its fixture API are
// reachable; every remote request is failed. Returns the live list of denied
// URLs so a test can prove the denial actually fired rather than assuming it.
async function denyNonLoopbackTraffic(page: Page): Promise<string[]> {
  const denied: string[] = [];
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (LOOPBACK_HOSTS.has(url.hostname)) return route.continue();
    denied.push(url.href);
    return route.abort("failed");
  });
  return denied;
}

// The expanded view must have exactly ONE genuinely overflowing auto/scroll
// region, and it must be the factual details pane. Computed CSS alone is not
// evidence, so this measures scrollHeight against clientHeight.
const surface = { pane: ".card-view-body", close: /^Close card$/ };

async function expectOneFactualScroller(preview: Locator) {
  const measured = await preview.evaluate((dialog, pane) => {
    const overflowing = [...dialog.querySelectorAll<HTMLElement>("*")]
      .filter((node) => {
        const style = getComputedStyle(node);
        const scrollable = style.overflowY === "auto" || style.overflowY === "scroll";
        return scrollable && node.scrollHeight > node.clientHeight + 1;
      })
      .map((node) => node.className);
    const aside = dialog.querySelector<HTMLElement>(pane);
    return {
      overflowing,
      asideClientHeight: aside?.clientHeight ?? 0,
      asideScrollHeight: aside?.scrollHeight ?? 0,
      shellClientHeight: dialog.clientHeight,
      shellScrollHeight: dialog.scrollHeight,
    };
  }, surface.pane);
  // The factual pane really exists and is the view's reading area.
  expect(measured.asideClientHeight).toBeGreaterThan(0);
  // CardView keeps at most one scroller: the right side on wide layouts, the
  // whole dialog when the layout stacks, and none when the card content fits.
  const asideOverflowing = measured.asideScrollHeight > measured.asideClientHeight + 1;
  const shellOverflowing = measured.shellScrollHeight > measured.shellClientHeight + 1;
  expect(asideOverflowing && shellOverflowing, "never two scroll regions").toBe(false);
  expect(measured.overflowing).toEqual(asideOverflowing ? [surface.pane.slice(1)] : []);
}

async function expandedScroller(page: Page, preview: Locator) {
  void page;
  const overflowing = await preview.evaluate((dialog) => {
    const aside = dialog.querySelector<HTMLElement>(".card-view-body");
    if (aside && aside.scrollHeight > aside.clientHeight + 1) return "aside";
    const style = getComputedStyle(dialog);
    const scrollable = style.overflowY === "auto" || style.overflowY === "scroll";
    return scrollable && dialog.scrollHeight > dialog.clientHeight + 1 ? "shell" : "none";
  });
  if (overflowing === "aside") return preview.locator(surface.pane);
  if (overflowing === "shell") return preview;
  return null;
}

// Real input, not a programmatic scrollTop write: the wheel must move the pane
// when the layout overflows, and the page behind stays locked either way.
async function expectWheelScrollsPane(page: Page, preview: Locator) {
  const aside = preview.locator(surface.pane);
  const scroller = await expandedScroller(page, preview);
  await aside.hover();
  const pageBefore = await page.evaluate(() => window.scrollY);
  if (!scroller) {
    await page.mouse.wheel(0, 400);
    expect(await page.evaluate(() => window.scrollY), "a fitted card does not chain to the page").toBe(pageBefore);
    return;
  }
  const before = await scroller.evaluate((element) => element.scrollTop);
  await page.mouse.wheel(0, 400);
  await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBeGreaterThan(before);
  await scroller.evaluate((element) => {
    const previous = element.style.scrollBehavior;
    element.style.scrollBehavior = "auto";
    element.scrollTop = 0;
    element.style.scrollBehavior = previous;
  });
  await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBe(0);
}

// Keyboard traversal reaches the pane's own controls, then PageDown moves it.
async function expectKeyboardScrollsPane(page: Page, preview: Locator) {
  let reachedPane = false;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    await page.keyboard.press("Tab");
    reachedPane = await preview.evaluate(
      (dialog, pane) => document.activeElement?.closest(pane) !== null && dialog.contains(document.activeElement),
      surface.pane,
    );
    if (reachedPane) break;
  }
  expect(reachedPane, "Tab traversal must reach a control inside the factual pane").toBe(true);
  const scroller = await expandedScroller(page, preview);
  if (!scroller) return;
  // Focus may already have scrolled the pane to its end.
  await scroller.evaluate((element) => {
    element.scrollTop = 0;
  });
  const before = await scroller.evaluate((element) => element.scrollTop);
  await page.keyboard.press("PageDown");
  await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBeGreaterThan(before);
  await page.waitForTimeout(400);
  await scroller.evaluate((element) => {
    const previous = element.style.scrollBehavior;
    element.style.scrollBehavior = "auto";
    element.scrollTop = 0;
    element.style.scrollBehavior = previous;
  });
  await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBe(0);
}

// Title, close, and image navigation stay put, the page behind stays locked, and
// nothing overflows horizontally. Cards, Decks and Collection show one view with
// its own visible heading.
async function expectFixedChromeAndNoHorizontalOverflow(page: Page, preview: Locator) {
  await expect(preview.getByRole("heading", { level: 2 })).toBeVisible();
  await expect(preview.getByRole("button", { name: surface.close })).toBeVisible();
  const shellBefore = await preview.boundingBox();
  const closeBefore = await preview.getByRole("button", { name: surface.close }).boundingBox();
  const aside = preview.locator(surface.pane);
  const pageScrollBefore = await page.evaluate(() => window.scrollY);
  // Scrolling the factual pane to its end must not move the dialog, the page
  // behind it, or the fixed title/close controls.
  await aside.evaluate((element) => {
    const previous = element.style.scrollBehavior;
    element.style.scrollBehavior = "auto";
    element.scrollTop = element.scrollHeight;
    element.style.scrollBehavior = previous;
  });
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
  const shellAfter = await preview.boundingBox();
  expect(shellBefore).not.toBeNull();
  expect(shellAfter).not.toBeNull();
  expect(Math.abs(shellAfter!.y - shellBefore!.y)).toBeLessThanOrEqual(1);
  expect(Math.abs(shellAfter!.height - shellBefore!.height)).toBeLessThanOrEqual(1);
  const closeAfter = await preview.getByRole("button", { name: surface.close }).boundingBox();
  expect(closeBefore).not.toBeNull();
  expect(closeAfter).not.toBeNull();
  expect(Math.abs(closeAfter!.y - closeBefore!.y)).toBeLessThanOrEqual(1);
  expect(Math.abs(closeAfter!.x - closeBefore!.x)).toBeLessThanOrEqual(1);
  expect(await page.evaluate(() => window.scrollY)).toBe(pageScrollBefore);
  // The modal dialog keeps the background inert.
  await expect(preview).toHaveAttribute("open", "");
  await aside.evaluate((element) => {
    element.scrollTop = 0;
  });
  const dimensions = await page.evaluate(() => ({
    width: document.documentElement.clientWidth,
    scrollWidth: document.documentElement.scrollWidth,
  }));
  expect(dimensions.scrollWidth).toBeLessThanOrEqual(dimensions.width);
}

// The complete required matrix, measured at each viewport.
async function expectExpandedViewMatrix(page: Page, preview: Locator) {
  for (const viewport of [
    { width: 1920, height: 1080 },
    { width: 654, height: 510 },
    { width: 390, height: 844 },
  ]) {
    await page.setViewportSize(viewport);
    await expectOneFactualScroller(preview);
    await expectWheelScrollsPane(page, preview);
    await expectKeyboardScrollsPane(page, preview);
    await expectFixedChromeAndNoHorizontalOverflow(page, preview);
  }
}

// Serve the guarded local image route with a local schematic so layout and
// scrolling are representative without any remote request.
async function mockLocalCardImage(page: Page) {
  await page.route("**/api/images/**", (route) =>
    route.fulfill({
      status: 200,
      contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="420"><rect width="300" height="420" fill="#244236"/></svg>',
    }),
  );
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// A printing tile exposes "View <name> image" when its scan is available and
// "View <name> printing details" when it is not (for example while offline).
// Both are the same focusable opener, so accept either.
function previewOpenerFor(page: Page, printedName: string) {
  return page
    .getByRole("button", { name: new RegExp(`^View ${escapeRegExp(printedName)} (image|printing details)$`) })
    .first();
}

// A deck row exposes its expanded view through a "... card details" control.
function deckRowOpenerFor(page: Page, cardName: string) {
  return page.getByRole("button", { name: new RegExp(`^View ${escapeRegExp(cardName)}.*card details`) }).first();
}

async function revealRowControls(row: Locator) {
  // Card facts add the stats button above the rows, so wait for it before centering.
  await expect(row.page().getByRole("button", { name: "Deck stats", exact: true })).toBeVisible();
  await row.evaluate((element) => element.scrollIntoView({ block: "center", behavior: "instant" }));
  await row.hover();
  // Clicking during the 120 ms reveal makes Playwright scroll the moving target away (#1834).
  await expect(row.locator(".deck-entry-edit-controls")).toHaveCSS("transform", /^(none|matrix\(1, 0, 0, 1, 0, 0\))$/);
}

// Open the Cards expanded view through the current set-printing flow. Card-name
// search now intentionally opens an inline oracle workspace; the printing-tile
// overlay is reached from the Set mode's exact printing list.
async function openCardsPreview(page: Page, searchTerm: string, thumbnailName: string) {
  await page.goto("/#cards");
  await page.getByRole("button", { name: "Set", exact: true }).click();
  const setCode = searchTerm.startsWith("Fixture Dawn")
    ? "TST"
    : searchTerm.startsWith("Fixture Tongue")
      ? "TNG"
      : searchTerm.startsWith("Fixture Hush")
        ? "HSH"
        : "LORE";
  await page.getByRole("searchbox", { name: "Set name or code" }).fill(setCode);
  const setMatch = page.locator(".set-option").filter({ hasText: setCode }).first();
  await expect(setMatch).toBeVisible();
  await setMatch.click();
  await expect(page.getByRole("heading", { name: new RegExp(`${setCode}`) })).toBeVisible();
  await page.getByRole("button", { name: "List", exact: true }).click();
  const opener = page.getByRole("button", { name: `Open ${thumbnailName} card details` }).first();
  await expect(opener).toBeVisible();
  await opener.click();
  await expect(page.locator("dialog.card-view .card-view-facts")).toBeVisible();
  return opener;
}

async function importDeckWithCard(page: Page, title: string, cardName: string, printingId: string) {
  await importDeckRows(page, title, [[cardName, printingId]]);
  await expect(page.getByRole("heading", { name: title, exact: true })).toBeVisible();
}

// Import collection lots from the overview first panel. The isolated legacy
// acceptance fixture has no named metadata, so this is the explicit Main fallback.
async function importCollectionLots(page: Page, csv: string) {
  await resetMainCollection(page);
  await page.goto("/#collection");
  const panel = await revealCollectionImport(page);
  await expect(panel.getByRole("heading", { name: "Import into the Main collection", exact: true })).toBeVisible();
  await panel.getByLabel("From file").setInputFiles({
    name: "collection.csv",
    mimeType: "text/csv",
    buffer: Buffer.from(csv, "utf-8"),
  });
  await continueCollectionImport(page);
  const importButton = panel.getByRole("button", { name: "Import", exact: true });
  await expect(importButton).toBeEnabled();
  const applyResponse = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" && new URL(response.url()).pathname === "/api/collection/import/apply",
  );
  await importButton.click();
  const response = await applyResponse;
  expect(response.ok(), await response.text()).toBeTruthy();
  await expectCollectionImportSucceeded(page, /now active|already active/);
  await page.goto("/#collection/main");
}

const KNOWN_TEXT_PRINTING = "30000000-0000-4000-8000-000000000011";

test("Cards view shows the card's own text, returns on browser Back and gives the focus back on Escape @mobile", async ({
  page,
}) => {
  await mockLocalCardImage(page);
  const opener = await openCardsPreview(page, "Fixture Lore", "Fixture Lore");
  const view = page.getByRole("dialog", { name: "Fixture Lore" });
  const rules = view.getByRole("region", { name: "Rules text" });
  await expect(rules).toContainText("Fixture oracle line 01.");
  await expect(rules).toContainText("Fixture oracle line 10.");
  await expect(rules).toContainText("Fixture flavor line 01.");
  await expect(view).not.toContainText("Snapshot");
  await expect(view).not.toContainText("Oracle");

  const beforeBack = new URL(page.url());
  expect(beforeBack.hash).toBe(`#cards/printing/${KNOWN_TEXT_PRINTING}`);
  await page.goBack();
  await expect(view).toBeHidden();
  await expect(page.getByRole("heading", { name: "Printings" })).toBeVisible();
  expect(new URL(page.url()).hash).toBe("#cards");

  await opener.click();
  await expect(view).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(view).toBeHidden();
  await expect(opener).toBeFocused();
});

test("Cards view turns a two-faced card and shows only that face's text", async ({ page }) => {
  await mockLocalCardImage(page);
  // The English fixture printing has one picture; a real two-faced card has one for each face.
  await page.route("**/api/cards/printing-picker?**", async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    for (const variant of body.variants) {
      const normalUri = { state: "known", value: "https://cards.scryfall.io/normal/fixture.jpg" };
      variant.images = [0, 1].map((faceIndex) => ({ faceIndex, normalUri }));
    }
    await route.fulfill({ response, json: body });
  });
  await page.goto("/#cards");
  await page.locator("#catalog-search").fill("Fixture Dawn");
  await page.locator("#catalog-search").press("Enter");
  await page.getByRole("button", { name: "Open Fixture Dawn // Fixture Dusk card details" }).first().click();
  const view = page.locator("dialog.card-view");
  const rules = view.getByRole("region", { name: "Rules text" });
  await expect(rules).toContainText("Synthetic fixture text.");
  await expect(rules).not.toContainText("Synthetic reverse-face fixture text.");
  await view.locator(".card-view-art button").click();
  await expect(rules).toContainText("Synthetic reverse-face fixture text.");
  await expect(rules).not.toContainText("Synthetic fixture text.");
  await expect(view.getByRole("heading", { name: "Fixture Dusk" })).toBeVisible();
});

test("Cards view swaps language-specific text without stale leakage", async ({ page }) => {
  await mockLocalCardImage(page);
  // One set and collector number in two languages.
  await openCardsPreview(page, "Fixture Tongue", "Fixture Tongue");
  const view = page.locator("dialog.card-view");
  const rules = view.getByRole("region", { name: "Rules text" });
  await expect(view.getByRole("heading", { name: "Fixture Flavor" })).toBeVisible();
  await expect(rules).toContainText("Fixture Tongue oracle text.");
  await expect(rules).toContainText("Fixture English flavor text.");
  expect(new URL(page.url()).hash).toBe("#cards/printing/30000000-0000-4000-8000-000000000012");

  const language = view.getByRole("combobox", { name: "Language" });
  await language.selectOption({ label: "Japanese" });
  await expect(rules).toContainText("Fixture Japanese printed text.");
  await expect(rules).toContainText("Fixture Japanese flavor text.");
  await expect(rules).not.toContainText("English");
  await expect(language.locator("option:checked")).toHaveText("Japanese");
  await language.selectOption({ label: "English" });
  await expect(rules).toContainText("Fixture Tongue oracle text.");
  await expect(rules).not.toContainText("Japanese");
});

test("Decks expanded view keeps one factual scroller, restores Back history, and returns Escape focus @mobile", async ({
  page,
}, testInfo) => {
  await mockLocalCardImage(page);
  const deckTitle = deckFixtureTitle("r8known", testInfo.project.name);
  await importDeckWithCard(page, deckTitle, "Fixture Lore", KNOWN_TEXT_PRINTING);
  const opener = deckRowOpenerFor(page, "Fixture Lore");
  await opener.click();
  const preview = page.locator("dialog.card-view");
  await expect(preview).toBeVisible();

  await expectLoreText(preview);
  await expectExpandedViewMatrix(page, preview);

  // Back returns to the dedicated deck page and closes the expanded view.
  await page.goBack();
  await expect(preview).toBeHidden();
  await expect(page.getByRole("heading", { name: deckTitle, exact: true })).toBeVisible();

  // Escape returns focus to the deck row control that opened the expanded view.
  await opener.click();
  await expect(preview).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(preview).toBeHidden();
  await expect(opener).toBeFocused();
});

test("Decks expanded view keeps the legacy pre-v7 printing unresolved", async ({ page }, testInfo) => {
  await mockLocalCardImage(page);
  const deckTitle = deckFixtureTitle("r8legacycard", testInfo.project.name);
  await importDeckWithCard(page, deckTitle, "Fixture Dawn // Fixture Dusk", "20000000-0000-4000-8000-000000000002");
  await deckRowOpenerFor(page, "Fixture Dawn // Fixture Dusk").click();
  const preview = page.locator("dialog.card-view");
  await expect(preview).toBeVisible();
  const rules = preview.getByRole("region", { name: "Rules text" });
  await expect(rules).toContainText("Synthetic fixture text.");
  await expect(rules).toContainText("Synthetic reverse-face fixture text.");
  // The printing's own words are unknown here; the view shows the rules text and says nothing about the gap.
  await expect(preview).not.toContainText("Unresolved");
  await expect(preview).not.toContainText("Snapshot");
});

test("Collection expanded view keeps one factual scroller, restores Back history, and returns Escape focus", async ({
  page,
}, testInfo) => {
  // The collection is a single shared inventory per database, so the mutating
  // import runs once; this test still resizes through the full viewport matrix,
  // including 390x844, on the desktop project.
  test.skip(
    testInfo.project.name === "chromium-mobile",
    "Collection is a shared singleton; the desktop project covers the full viewport matrix.",
  );
  await mockLocalCardImage(page);
  await page.goto("/#collection/main");
  // One fresh-v7 known-text lot and one fresh-v7 known-empty lot.
  await importCollectionLots(
    page,
    "Quantity,Scryfall ID,Finish,Language\n1,30000000-0000-4000-8000-000000000011,normal,en\n1,30000000-0000-4000-8000-000000000001,normal,en\n",
  );
  await expect(page.locator(".collection-card")).toHaveCount(2);

  const opener = previewOpenerFor(page, "Fixture Lore");
  await opener.click();
  const preview = page.locator("dialog.card-view");
  await expect(preview).toBeVisible();
  const rules = preview.getByRole("region", { name: "Rules text" });
  await expect(rules).toContainText("Fixture oracle line 01.");
  await expect(rules).toContainText("Fixture flavor line 01.");
  await expect(preview).toContainText("1 copy · Near mint");
  await expect(preview).not.toContainText("Snapshot");
  await expect(preview).not.toContainText("Source details");
  const lotHash = new URL(page.url()).hash;
  expect(lotHash).toContain("#collection/lot/");
  await expectExpandedViewMatrix(page, preview);

  // A single activation keeps the visible card and route synchronized; keyboard
  // arrows use the same loaded-lot order, and clicking the backdrop dismisses.
  const currentTitle = await preview.locator(".sheet-title").innerText();
  const currentLotHash = new URL(page.url()).hash;
  await preview.getByRole("button", { name: "Next card" }).click();
  await expect.poll(() => new URL(page.url()).hash).not.toBe(currentLotHash);
  await expect(preview.locator(".sheet-title")).not.toHaveText(currentTitle);
  await expect(rules).not.toContainText("Fixture oracle line 01.");
  const nextLotHash = new URL(page.url()).hash;
  await page.keyboard.press("ArrowLeft");
  await expect.poll(() => new URL(page.url()).hash).not.toBe(nextLotHash);
  await expect(preview.locator(".sheet-title")).toHaveText(currentTitle);
  await expect(rules).toContainText("Fixture oracle line 01.");
  await page.keyboard.press("ArrowRight");
  await expect(preview.locator(".sheet-title")).not.toHaveText(currentTitle);
  await expect(rules).not.toContainText("Fixture oracle line 01.");
  await page.keyboard.press("ArrowLeft");
  await expect(preview.locator(".sheet-title")).toHaveText(currentTitle);
  await expect(rules).toContainText("Fixture oracle line 01.");
  // Clicking the card keeps the expanded view open; a drag that starts inside
  // and ends on the dark backdrop does not dismiss it either.
  await preview.locator(".sheet-title").click();
  await expect(preview).toBeVisible();
  const previewBox = await preview.boundingBox();
  expect(previewBox).not.toBeNull();
  await page.mouse.move(previewBox!.x + previewBox!.width / 2, previewBox!.y + previewBox!.height / 2);
  await page.mouse.down();
  await page.mouse.move(5, 5, { steps: 4 });
  await page.mouse.up();
  await expect(preview).toBeVisible();
  await page.mouse.click(5, 5);
  await expect(preview).toBeHidden();

  // Back returns to the collection list and closes the expanded view.
  await opener.click();
  await expect(preview).toBeVisible();
  await page.goBack();
  await expect(preview).toBeHidden();
  await expect(page.locator(".collection-card")).toHaveCount(2);
  expect(new URL(page.url()).hash).toBe("#collection/main");

  // Escape returns focus to the collection tile that opened the expanded view.
  await opener.click();
  await expect(preview).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(preview).toBeHidden();
  await expect(opener).toBeFocused();
});

test("Collection expanded view omits confirmed-empty optional text sections", async ({ page }, testInfo) => {
  test.skip(
    testInfo.project.name === "chromium-mobile",
    "Collection is a shared singleton; the desktop project covers this scenario.",
  );
  // Remote traffic stays denied, and the guarded local image route is served by the
  // test so the tile keeps its stable opener label. Without this the route falls
  // back to the unreachable provider and the tile renders its explicit
  // "image unavailable" state, whose accessible name is a different pattern; the
  // offline image state itself is covered by the dedicated denial test.
  await denyNonLoopbackTraffic(page);
  await mockLocalCardImage(page);
  await page.goto("/#collection/main");
  await importCollectionLots(
    page,
    "Quantity,Scryfall ID,Finish,Language\n1,30000000-0000-4000-8000-000000000001,normal,en\n",
  );
  await previewOpenerFor(page, "Fixture Art 01").click();
  const preview = page.locator("dialog.card-view");
  await expect(preview).toBeVisible();
  // Freshly v7-normalized: absent English localized printed text is not-applicable
  // and absent flavor is known empty. These are different states, and the card
  // view shows only the rules text, with no section, blank or placeholder copy.
  const rules = preview.getByRole("region", { name: "Rules text" });
  await expect(rules).toContainText("Synthetic fixture text for art option 01.");
  await expect(rules.locator("p")).toHaveCount(1);
  await expect(preview.getByRole("heading", { name: "Oracle text" })).toHaveCount(0);
  await expect(preview.getByRole("heading", { name: "Printed text" })).toHaveCount(0);
  await expect(preview.getByRole("heading", { name: "Flavor text" })).toHaveCount(0);
  await expect(preview.locator(".preview-text--blank")).toHaveCount(0);
  await expect(preview).not.toContainText("Not applicable");
  await expect(preview).not.toContainText("Blank");
  await expect(preview).not.toContainText("Source details");
  await expectFixedChromeAndNoHorizontalOverflow(page, preview);
});

test("Cards view falls back to the rules text for a language printing without its own words", async ({ page }) => {
  await mockLocalCardImage(page);
  await openCardsPreview(page, "Fixture Hush", "Fixture Hush");
  const view = page.locator("dialog.card-view");
  const rules = view.getByRole("region", { name: "Rules text" });
  await expect(rules).toContainText("Fixture Hush oracle text.");
  await expect(rules).toContainText("Fixture Hush English flavor text.");
  await view.getByRole("combobox", { name: "Language" }).selectOption({ label: "Japanese" });
  await expect(rules).not.toContainText("English");
  await expect(rules).toHaveText("Fixture Hush oracle text.");
});

test("Decks expanded view omits confirmed-empty optional text for the exact printing", async ({ page }, testInfo) => {
  await mockLocalCardImage(page);
  const deckTitle = deckFixtureTitle("r8hush", testInfo.project.name);
  // The exact in-deck printing is the Japanese one, whose printed and flavor boxes
  // are confirmed empty.
  await importDeckWithCard(page, deckTitle, "Fixture Hush", "30000000-0000-4000-8000-000000000015");
  await deckRowOpenerFor(page, "Fixture Hush").click();
  const preview = page.locator("dialog.card-view");
  await expect(preview).toBeVisible();
  await expect(preview.getByRole("region", { name: "Rules text" })).toHaveText("Fixture Hush oracle text.");
  await expect(preview.getByRole("heading", { name: "Oracle text" })).toHaveCount(0);
  await expect(preview.getByRole("heading", { name: "Printed text" })).toHaveCount(0);
  await expect(preview.getByRole("heading", { name: "Flavor text" })).toHaveCount(0);
  // The omitted presentation does not change the exact deck-row printing identity.
  expect(new URL(page.url()).hash).toContain("printing/30000000-0000-4000-8000-000000000015");
});

test("Cards view stays complete with every non-loopback request denied", async ({ page }) => {
  const denied = await denyNonLoopbackTraffic(page);
  const opener = await openCardsPreview(page, "Fixture Lore", "Fixture Lore");
  const view = page.locator("dialog.card-view");
  const rules = view.getByRole("region", { name: "Rules text" });
  await expect(rules).toContainText("Fixture oracle line 01.");
  await expect(rules).toContainText("Fixture flavor line 01.");
  expect(new URL(page.url()).hash).toBe(`#cards/printing/${KNOWN_TEXT_PRINTING}`);
  // Any entry here means a remote dependency crept in.
  expect(denied).toEqual([]);
  // The scan is served locally or reported as missing, never a blank frame.
  await expect(view.locator(".card-view-art img, .card-view-art .card-view-no-picture").first()).toBeVisible();
  await expect(opener).not.toBeFocused();
});

test("Wishlist keeps focus after add and remove and stays axe-clean", async ({ page }) => {
  const oracleId = "50000000-0000-4000-8000-000000000031";
  const first = {
    itemId: "60000000-0000-4000-8000-000000000031",
    oracleId,
    name: "Fixture Alpha",
    quantity: 1,
    printingId: null,
    finish: null,
    note: "",
    createdAt: "2026-11-01T00:00:00.000Z",
    updatedAt: "2026-11-01T00:00:00.000Z",
  };
  const second = {
    ...first,
    itemId: "60000000-0000-4000-8000-000000000032",
    oracleId: "50000000-0000-4000-8000-000000000032",
    name: "Fixture Bravo",
  };
  const added = {
    ...first,
    itemId: "60000000-0000-4000-8000-000000000033",
    oracleId: "50000000-0000-4000-8000-000000000033",
    name: "Fixture Wish",
  };
  let items = [first, second];
  const wishlistId = "60000000-0000-4000-8000-000000000030";
  const summary = () => ({
    wishlistId,
    name: "Wishlist",
    accentColor: null,
    coverImage: null,
    revision: items.length,
    createdAt: "2026-11-01T00:00:00.000Z",
    updatedAt: "2026-11-01T00:00:00.000Z",
    entries: items.length,
    copies: items.length,
    value: { currency: "USD", amount: null, unknownPrices: items.length },
  });
  const wishlist = () => ({ ...summary(), items, printingLabels: {}, facts: [], owned: {} });
  await page.route(
    (url) => url.pathname === "/api/wishlists",
    (route) => route.fulfill({ json: { wishlists: [{ ...summary(), fallbackImage: null }] } }),
  );
  await page.route(
    (url) => url.pathname === `/api/wishlists/${wishlistId}`,
    (route) => route.fulfill({ json: wishlist() }),
  );
  await page.route(
    (url) => url.pathname === `/api/wishlists/${wishlistId}/items`,
    (route) => {
      items = [...items, added];
      return route.fulfill({ json: wishlist() });
    },
  );
  await page.route(
    (url) => url.pathname.startsWith(`/api/wishlists/${wishlistId}/items/`),
    (route) => {
      const itemId = new URL(route.request().url()).pathname.split("/").at(-1);
      items = items.filter((item) => item.itemId !== itemId);
      return route.fulfill({ json: wishlist() });
    },
  );
  await page.route(
    (url) => url.pathname === "/api/cards/search",
    (route) =>
      route.fulfill({
        json: {
          query: "Fixture",
          matches: [
            {
              oracleId: added.oracleId,
              canonicalName: added.name,
              matchedName: added.name,
              matchKind: "primary",
              sourceSnapshotId: "70000000-0000-4000-8000-000000000031",
            },
          ],
        },
      }),
  );
  await page.goto(`/#wishlist/${wishlistId}`);
  await expect(page.getByRole("heading", { name: "Wishlist", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "List", exact: true }).click();
  const removes = page.getByRole("button", { name: /^Remove Fixture/u });
  await expect(removes).toHaveCount(2);
  const axe = await new AxeBuilder({ page }).include(".wishlist-page").analyze();
  expect(axe.violations.filter(({ impact }) => impact === "critical" || impact === "serious")).toEqual([]);

  const input = page.getByRole("searchbox", { name: "Search cards to add", exact: true });
  await input.fill("Fixture");
  const add = page.getByLabel("Card search results").getByRole("button", { name: /Fixture Wish/u });
  await expect(add).toBeVisible();
  await add.click();
  await expect(removes).toHaveCount(3);
  await expect(input).toBeFocused();

  await removes.first().click();
  await expect(removes).toHaveCount(2);
  // The next card takes the focus.
  await expect(page.locator(".wishlist-page [data-entry-id]").first()).toBeFocused();
});

test("the page and top bar keep their width when a classic scrollbar appears", async () => {
  // A real Windows window keeps classic scrollbars. The page draws its own thumb in the
  // right margin, so keep classic scrollbars on to catch layout-width regressions.
  const browser = await chromium.launch({ channel: "chromium", ignoreDefaultArgs: ["--hide-scrollbars"] });
  try {
    const page = await browser.newPage({ viewport: { width: 1024, height: 1600 } });
    await page.addInitScript(() => {
      const shell = window as unknown as { archiveShell: unknown; closeCalls?: number };
      shell.archiveShell = {
        windowControls: {
          minimise() {},
          toggleMaximise() {},
          close() {
            shell.closeCalls = (shell.closeCalls ?? 0) + 1;
          },
          onMaximisedChange: () => () => {},
        },
      };
    });
    const origin = process.env.MTG_E2E_BASE_URL ?? `http://127.0.0.1:${process.env.MTG_ACCEPTANCE_PORT ?? "4312"}`;
    await page.goto(`${origin}/`);

    const measure = () =>
      page.evaluate(() => {
        const box = (selector: string) => {
          const { top, bottom, x, right, width, height } = document.querySelector(selector)!.getBoundingClientRect();
          return { top, bottom, x, right, width, height };
        };
        const corner = document.elementFromPoint(innerWidth - 2, 2);
        return {
          innerWidth,
          innerHeight,
          clientWidth: document.documentElement.clientWidth,
          scrollWidth: document.documentElement.scrollWidth,
          scrollHeight: document.documentElement.scrollHeight,
          clientHeight: document.documentElement.clientHeight,
          scrollY: window.scrollY,
          brand: box(".brand"),
          nav: box(".topbar nav"),
          topbar: box(".topbar"),
          footer: box("footer"),
          status: box(".service-state"),
          gear: box(".maintenance-gear-button"),
          close: box(".window-control-button--close"),
          main: box("main"),
          controls: box(".window-controls"),
          cornerHit: Boolean(corner?.closest(".window-control-button--close")),
          track: box(".page-scrollbar"),
          thumb: box(".page-scrollbar-thumb"),
        };
      });
    const expectViewportLayout = (state: Awaited<ReturnType<typeof measure>>) => {
      expect(state.clientWidth).toBe(state.innerWidth);
      expect(state.scrollWidth).toBeLessThanOrEqual(state.innerWidth);
      for (const edge of [state.controls, state.close, state.topbar, state.footer]) {
        expect(Math.abs(edge.right - state.innerWidth)).toBeLessThanOrEqual(1);
      }
      expect(state.controls.top).toBeLessThanOrEqual(1);
      expect(state.close.top).toBeLessThanOrEqual(1);
      expect(state.status.top).toBeGreaterThanOrEqual(state.controls.bottom - 1);
      expect(state.gear.top).toBeGreaterThanOrEqual(state.controls.bottom - 1);
      const center = state.nav.top + state.nav.height / 2;
      for (const item of [state.brand, state.status, state.gear]) {
        expect(Math.abs(item.top + item.height / 2 - center), "banner row alignment").toBeLessThanOrEqual(1);
      }
      expect(Math.abs(state.topbar.x)).toBeLessThanOrEqual(1);
      expect(Math.abs(state.footer.x)).toBeLessThanOrEqual(1);
    };
    const expectSameLayout = (short: Awaited<ReturnType<typeof measure>>, long: typeof short) => {
      for (const [name, before, after] of [
        ["brand", short.brand.x, long.brand.x],
        ["nav", short.nav.x, long.nav.x],
        ["main", short.main.x, long.main.x],
        ["gear", short.gear.x, long.gear.x],
      ] as const) {
        expect(Math.abs(before - after), `${name} x with and without a scrollbar`).toBeLessThanOrEqual(1);
      }
      expect(
        Math.abs(short.main.width - long.main.width),
        "main width with and without a scrollbar",
      ).toBeLessThanOrEqual(1);
      for (const state of [short, long]) expectViewportLayout(state);
    };
    const expectPageScrollbar = (state: Awaited<ReturnType<typeof measure>>) => {
      const { track, thumb } = state;
      expect(track.top).toBeGreaterThanOrEqual(state.topbar.bottom - 1);
      expect(track.bottom).toBeLessThanOrEqual(Math.min(state.innerHeight, state.footer.top) + 1);
      expect(track.x).toBeGreaterThanOrEqual(state.main.right - 1);
      expect(Math.abs(track.right - state.innerWidth)).toBeLessThanOrEqual(1);
      expect(thumb.top).toBeGreaterThanOrEqual(track.top - 1);
      expect(thumb.bottom).toBeLessThanOrEqual(track.bottom + 1);
      expect(thumb.height).toBeLessThan(track.height);
    };

    const short = await measure();
    expect(short.scrollHeight, "short page content does not scroll").toBeLessThanOrEqual(short.clientHeight);
    const rail = page.locator(".page-scrollbar");
    await expect(rail).toBeHidden();
    expect(short.cornerHit, "the window X is hittable in the true top-right corner").toBe(true);
    expectViewportLayout(short);

    await page.setViewportSize({ width: 1024, height: 720 });
    await page.evaluate(() => {
      const filler = document.createElement("div");
      filler.style.height = "3000px";
      document.querySelector("main")!.append(filler);
    });
    await expect(rail.locator(".page-scrollbar-thumb")).toBeVisible();
    await expect(rail).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    const long = await measure();
    expect(long.scrollHeight, "the long page scrolls").toBeGreaterThan(long.clientHeight);
    expectSameLayout(short, long);
    expectPageScrollbar(long);
    expect(long.cornerHit, "the window X is hittable in the true top-right corner").toBe(true);
    await page.mouse.click(long.innerWidth - 2, 2);
    expect(await page.evaluate(() => (window as unknown as { closeCalls?: number }).closeCalls)).toBe(1);

    const { thumb, track } = long;
    await page.mouse.move(thumb.x + thumb.width / 2, thumb.top + thumb.height / 2);
    await page.mouse.down();
    await page.mouse.move(track.x + track.width / 2, track.bottom - 1, { steps: 12 });
    await page.mouse.up();
    await expect
      .poll(() => page.evaluate(() => window.scrollY), { message: "dragging the thumb reaches the page bottom" })
      .toBeGreaterThanOrEqual(long.scrollHeight - long.innerHeight - 2);
    const atBottom = await measure();
    expect(atBottom.footer.top, "the footer is visible at the bottom").toBeLessThan(atBottom.innerHeight);
    expectPageScrollbar(atBottom);
    expect(Math.abs(atBottom.thumb.bottom - atBottom.track.bottom)).toBeLessThanOrEqual(1);

    await page.keyboard.press("Home");
    await expect
      .poll(() => page.evaluate(() => window.scrollY), { message: "Home returns the page to the top" })
      .toBe(0);
    await page.keyboard.press("PageDown");
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
    await page.keyboard.press("End");
    await expect
      .poll(() => page.evaluate(() => window.scrollY))
      .toBeGreaterThanOrEqual(long.scrollHeight - long.innerHeight - 2);

    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await expect(page.locator("#settings-overlay")).toBeVisible();
    await expect(rail).toBeHidden();
    expectSameLayout(long, await measure());
    await page.keyboard.press("Escape");
    await expect(rail).toBeVisible();
    await expect
      .poll(() => page.evaluate(() => window.scrollY))
      .toBeGreaterThanOrEqual(long.scrollHeight - long.innerHeight - 2);
  } finally {
    await browser.close();
  }
});

test("a binder dialog locks the page without moving the top bar", async ({ page }) => {
  await page.addInitScript(() => {
    (window as unknown as { archiveShell: unknown }).archiveShell = {
      windowControls: { minimise() {}, toggleMaximise() {}, close() {}, onMaximisedChange: () => () => {} },
    };
  });
  await page.route("**/api/collection/named/collections", (route) =>
    route.fulfill({ json: { state: "available", collections: [] } }),
  );
  await page.route("**/api/physical/locations", (route) =>
    route.fulfill({
      json: {
        state: "available",
        sourceHeads: [],
        ownedQuantity: 0,
        binderQuantity: 0,
        registeredQuantity: 0,
        locations: [],
      },
    }),
  );
  await page.route("**/api/commander-profile/status", (route) =>
    route.fulfill({
      json: {
        state: "unavailable",
        reason: "profile-storage-unavailable",
        active: null,
        candidate: null,
        setup: { state: "unavailable", reason: "not configured" },
      },
    }),
  );
  await page.setViewportSize({ width: 1024, height: 720 });
  await page.goto("/#collection");
  const newBinder = page.getByRole("button", { name: "New Binder" }).first();
  await expect(newBinder).toBeEnabled();
  await page.evaluate(() => {
    const filler = document.createElement("div");
    filler.style.height = "3000px";
    document.querySelector("main")!.append(filler);
    window.scrollTo(0, 500);
  });
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(500);

  const layout = () =>
    page.evaluate(() => {
      const left = (selector: string) => document.querySelector(selector)!.getBoundingClientRect().x;
      const controls = document.querySelector(".window-controls")!.getBoundingClientRect();
      return {
        brand: left(".brand"),
        nav: left(".topbar nav"),
        gear: left(".maintenance-gear-button"),
        controlsInset: innerWidth - controls.right,
        controlsTop: controls.top,
        innerWidth,
        scrollWidth: document.documentElement.scrollWidth,
        scrollY: window.scrollY,
      };
    });
  const expectSameX = (before: Awaited<ReturnType<typeof layout>>, after: typeof before) => {
    for (const key of ["brand", "nav", "gear"] as const) {
      expect(Math.abs(before[key] - after[key]), `${key} x with the dialog open or closed`).toBeLessThanOrEqual(0.5);
    }
    expect(Math.abs(after.controlsInset), "window controls reach the true right edge").toBeLessThanOrEqual(1);
    expect(after.controlsTop, "window controls stay flush top").toBeLessThanOrEqual(2);
  };

  const before = await layout();
  // Programmatic click keeps the page at its scrolled position; a Playwright click
  // would scroll the off-screen trigger into view first.
  await page.evaluate(() => document.querySelector<HTMLButtonElement>(".collection-new-binder")!.click());
  const dialog = page.getByRole("dialog", { name: "New binder" });
  await expect(dialog).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.scrollY), "the dialog keeps the page position").toBe(500);
  expectSameX(before, await layout());

  await page.mouse.move(512, 400);
  await page.mouse.wheel(0, 800);
  await expect.poll(() => page.evaluate(() => window.scrollY), "a wheel cannot scroll the page").toBe(500);
  await page.evaluate(() => window.scrollBy(0, 800));
  await expect.poll(() => page.evaluate(() => window.scrollY), "a programmatic scroll cannot move the page").toBe(500);

  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  const closed = await layout();
  expectSameX(before, closed);
  expect(closed.scrollY, "closing restores the same page position").toBe(500);
  expect(closed.scrollWidth, "the page does not gain horizontal overflow").toBeLessThanOrEqual(closed.innerWidth);
});
