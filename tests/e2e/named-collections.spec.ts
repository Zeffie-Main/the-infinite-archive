import { readFile } from "node:fs/promises";
import AxeBuilder from "@axe-core/playwright";
import { type APIRequestContext, expect, type Locator, type Page, type Route, test } from "@playwright/test";
import {
  chooseImportedDestination,
  chooseNewCollectionDestination,
  collectionContinueButton,
  collectionCreateBinderButton,
  collectionCsvFileInput,
  collectionCsvInput,
  collectionDestinationCard,
  collectionDestinationSearch,
  collectionImportButton,
  collectionImportPanel,
  collectionImportRegion,
  collectionNewBinderDialog,
  collectionNewCollectionTrigger,
  collectionNewNameInput,
  collectionOptionsTrigger,
  collectionStageCancel,
  collectionTextInput,
  continueCollectionImport,
  ensureCollectionInputStage,
  expectCollectionImportStillOpen,
  expectCollectionImportSucceeded,
  hideCollectionImport,
  importedDestinationLabels,
  revealCollectionImport,
  stageCollectionFile,
  startCollectionImport,
} from "./collection-import-helpers.js";
import { closeMaintenance, openMaintenanceTool } from "./maintenance-helpers.js";

type NamedFixture = {
  ids: { alpha: string; bravo: string; manual: string; main: string };
  printingId: string;
  englishPrintingId: string;
  cardName: string;
  setCode: string;
  csvFive: string;
  csvTwo: string;
  csvEnglish: string;
  csvCorrection: string;
};

let activeFixture: NamedFixture | null = null;

type PrintingApplyBody = {
  csv: string;
  corrections: Array<{ rowNumber: number; printingId: string }>;
  acknowledgeWarnings: boolean;
};

async function resetFixtureNames(request: APIRequestContext, authored: NamedFixture) {
  await setCollectionName(request, authored.ids.alpha, "Alpha");
  await setCollectionName(request, authored.ids.bravo, "Bravo");
  await setCollectionName(request, authored.ids.manual, "Manual");
  await setCollectionName(request, authored.ids.main, "Main collection");
}

async function fixture(page: Page): Promise<NamedFixture> {
  const response = await page.request.get("/test-control/fixture");
  const body = await response.text();
  expect(response.ok(), `fixture request returned ${response.status()}: ${body}`).toBeTruthy();
  const authored = JSON.parse(body) as NamedFixture;
  // Reset fixture labels through the same metadata API that the UI uses. This
  // keeps rename tests independent while preserving the fixture collections' IDs.
  activeFixture = authored;
  await resetFixtureNames(page.request, authored);
  return authored;
}

async function writeHeaders(request: APIRequestContext) {
  const healthResponse = await request.get("/api/health");
  expect(healthResponse.ok()).toBeTruthy();
  const health = await healthResponse.json();
  return {
    Origin: new URL(test.info().project.use.baseURL ?? "").origin,
    "x-mtg-tool-write-token": health.writeToken as string,
  };
}

async function setCollectionName(request: APIRequestContext, collectionId: string, displayName: string) {
  const headers = await writeHeaders(request);
  const currentResponse = await request.get(`/api/collection/named/collections/${collectionId}?limit=1`);
  expect(currentResponse.ok()).toBeTruthy();
  const current = await currentResponse.json();
  const response = await request.patch(`/api/collection/named/collections/${collectionId}`, {
    headers,
    data: { displayName, expectedDisplayName: current.displayName },
  });
  expect(response.ok(), await response.text()).toBeTruthy();
  expect(await response.json()).toMatchObject({ collectionId, displayName });
}

test.afterEach(async ({ page }) => {
  // Restore fixture writer assumptions after rename coverage so every following
  // test and browser project starts with the authored labels it resolves by name.
  if (activeFixture) await resetFixtureNames(page.request, activeFixture);
});

function importPanel(page: Page) {
  return collectionImportPanel(page);
}

/** The named list is the exact "Collections" region, not the outer overview. */
function collectionsRegion(page: Page) {
  return page.getByRole("region", { name: "Collections", exact: true });
}

async function uploadOverviewCsv(page: Page, name: string, contents: string) {
  await stageCollectionFile(page, name, contents);
}

/** Opens the shared New binder control and fills its focused name field. */
async function chooseNewName(page: Page, name: string) {
  const input = await chooseNewCollectionDestination(page);
  await input.fill(name);
}

/**
 * A genuinely authored ManaBox row with every metadata field the scoped CSV
 * export requires. Routine fixture imports intentionally stay minimal, so export
 * tests upgrade just their own pair before asserting exact CSV bytes.
 */
function authoredManaboxCsv(printingId: string, quantity: number, manaboxId: string) {
  return [
    "Name,Set code,Set name,Collector number,Foil,Rarity,Quantity,ManaBox ID,Scryfall ID,Purchase price,Misprint,Altered,Condition,Language,Purchase price currency,Added",
    // Added must be an ISO 8601 timestamp with an offset, not a date-only value.
    `Fixture Dawn // Fixture Dusk,TST,Test Fixture Set,002a,normal,common,${quantity},${manaboxId},${printingId},0.00,false,false,Near Mint,en,USD,2026-01-01T00:00:00.000Z`,
  ].join("\n");
}

async function waitForImportResponse(page: Page) {
  return await page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname === "/api/collection/named/import/apply",
  );
}

function waitForImportedBinderPresentation(page: Page, name: string) {
  return page.waitForResponse((response) => {
    const request = response.request();
    return (
      request.method() === "PATCH" &&
      /^\/api\/collection\/named\/collections\/[^/]+$/u.test(new URL(response.url()).pathname) &&
      request.postDataJSON()?.displayName === name
    );
  });
}

/** One explicit Import submits exactly one guarded apply; there is no review loop. */
async function submitStagedImport(page: Page) {
  const applyResponse = waitForImportResponse(page);
  await startCollectionImport(page);
  return await applyResponse;
}

function detailTitle(page: Page) {
  return page.locator(".collection-page:not(.collection-overview):visible .collection-detail-title");
}

function visibleCollectionDetail(page: Page) {
  return page.locator(".collection-page:not(.collection-overview):visible");
}

function detailBinderMenuTrigger(page: Page) {
  return visibleCollectionDetail(page).locator(".binder-box-menu__trigger");
}

function binderExportAction(page: Page) {
  return page.locator(".binder-box-menu__panel").getByRole("button", { name: "Export", exact: true });
}

async function openBinderMenu(page: Page) {
  const trigger = detailBinderMenuTrigger(page);
  await expect(trigger).toBeVisible();
  await trigger.click();
  const panel = page.locator(".binder-box-menu__panel");
  await expect(panel).toBeVisible();
  return panel;
}

async function downloadCollectionExport(page: Page) {
  const downloadEvent = page.waitForEvent("download");
  await openBinderMenu(page);
  await binderExportAction(page).click();
  return await downloadEvent;
}

function exportRequestPattern(collectionId: string) {
  return new RegExp(`/api/collection/named/collections/${collectionId}/export\\.csv`, "u");
}

function namedDetailRequestPattern(collectionId: string) {
  return new RegExp(`/api/collection/named/collections/${collectionId}\\?`, "u");
}

async function renameLayoutMetrics(target: Locator) {
  return target.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return {
      fontFamily: style.fontFamily,
      fontSize: style.fontSize,
      fontWeight: style.fontWeight,
      lineHeight: style.lineHeight,
      left: rect.left,
      top: rect.top,
      right: rect.right,
      bottom: rect.bottom,
      width: rect.width,
      height: rect.height,
      centerY: rect.top + rect.height / 2,
    };
  });
}

async function renameFirstLineTop(target: Locator) {
  return target.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    const lineHeight = Number.parseFloat(style.lineHeight);
    const isInput = element instanceof HTMLInputElement;
    return {
      lineHeight,
      lineTop: isInput ? rect.top + (rect.height - lineHeight) / 2 : rect.top + Number.parseFloat(style.paddingTop),
    };
  });
}

function expectSameRenameBox(
  actual: Awaited<ReturnType<typeof renameLayoutMetrics>>,
  expected: Awaited<ReturnType<typeof renameLayoutMetrics>>,
) {
  for (const key of ["left", "top", "width", "height"] as const) {
    expect(actual[key], key).toBeCloseTo(expected[key], 1);
  }
}

async function applyAuthoredCsv(request: APIRequestContext, collectionId: string, csv: string): Promise<void> {
  const healthResponse = await request.get("/api/health");
  const health = await healthResponse.json();
  const headers = {
    Origin: new URL(test.info().project.use.baseURL ?? "").origin,
    "x-mtg-tool-write-token": health.writeToken as string,
  };
  const previewResponse = await request.post("/api/collection/named/import/preview", {
    headers,
    data: { csv, format: "auto", corrections: [], destination: { kind: "existing", collectionId } },
  });
  expect(previewResponse.ok(), await previewResponse.text()).toBeTruthy();
  const review = await previewResponse.json();
  const authoredPreviewDetails = JSON.stringify({
    csv,
    destination: review.destination,
    state: review.preview.state,
    summary: review.preview.summary,
    rows: review.preview.rows,
    issues: review.preview.issues,
  });
  expect(review.destination).toEqual({ kind: "existing", collectionId });
  expect(review.preview.summary.sourceRows, authoredPreviewDetails).toBe(1);
  expect(review.preview.summary.matchedRows, authoredPreviewDetails).toBe(1);
  const applyResponse = await request.post("/api/collection/named/import/apply", {
    headers,
    data: {
      csv,
      format: "auto",
      corrections: [],
      destination: review.destination,
      contentSha256: review.preview.contentSha256,
      sourceContentSha256: review.preview.sourceContentSha256,
      destinationReviewFingerprint: review.destinationReviewFingerprint,
      expectedActiveSnapshotId: review.expectedActiveSnapshotId,
      expectedCatalogReview: review.expectedCatalogReview,
      acknowledgeWarnings: true,
    },
  });
  expect(applyResponse.ok(), await applyResponse.text()).toBeTruthy();
  expect((await applyResponse.json()).quantity).toBe(Number(csv.match(/,(\d+),/)?.[1]));
}

async function applyAuthoredNewCsv(request: APIRequestContext, name: string, csv: string): Promise<string> {
  const healthResponse = await request.get("/api/health");
  const health = await healthResponse.json();
  const headers = {
    Origin: new URL(test.info().project.use.baseURL ?? "").origin,
    "x-mtg-tool-write-token": health.writeToken as string,
  };
  const previewResponse = await request.post("/api/collection/named/import/preview", {
    headers,
    data: { csv, format: "auto", corrections: [], destination: { kind: "new", name } },
  });
  expect(previewResponse.ok(), await previewResponse.text()).toBeTruthy();
  const review = await previewResponse.json();
  expect(review.destination).toMatchObject({ kind: "new", name });
  const applyResponse = await request.post("/api/collection/named/import/apply", {
    headers,
    data: {
      csv,
      format: "auto",
      corrections: [],
      destination: review.destination,
      contentSha256: review.preview.contentSha256,
      sourceContentSha256: review.preview.sourceContentSha256,
      destinationReviewFingerprint: review.destinationReviewFingerprint,
      expectedActiveSnapshotId: review.expectedActiveSnapshotId,
      expectedCatalogReview: review.expectedCatalogReview,
      acknowledgeWarnings: true,
    },
  });
  expect(applyResponse.ok(), await applyResponse.text()).toBeTruthy();
  const applied = await applyResponse.json();
  const expectedQuantity = csv
    .trim()
    .split(/\r?\n/u)
    .slice(1)
    .reduce((total, row) => total + Number(row.split(",")[1]), 0);
  expect(applied.quantity).toBe(expectedQuantity);
  return applied.collectionId as string;
}

async function deleteAuthoredBinder(request: APIRequestContext, collectionId: string): Promise<void> {
  const detailResponse = await request.get(`/api/collection/named/collections/${collectionId}`);
  if (detailResponse.status() === 404) return;
  expect(detailResponse.ok(), await detailResponse.text()).toBeTruthy();
  const detail = await detailResponse.json();
  const removed = await request.post(`/api/collection/named/collections/${collectionId}/delete`, {
    headers: await writeHeaders(request),
    data: {
      expectedDisplayName: detail.displayName,
      expectedActiveSnapshotId: detail.activeSnapshotId ?? null,
      expectedRelocatedCopies: 0,
    },
  });
  expect(removed.ok(), await removed.text()).toBeTruthy();
}

async function ensureAuthoredPair(page: Page, authored: NamedFixture) {
  // Imports now add, so recreate the pair instead of relying on replacement to
  // reset the previous test's cards. The new binders keep the authored names.
  await deleteAuthoredBinder(page.request, authored.ids.alpha);
  await deleteAuthoredBinder(page.request, authored.ids.bravo);
  authored.ids.alpha = await applyAuthoredNewCsv(page.request, "Alpha", authored.csvFive);
  authored.ids.bravo = await applyAuthoredNewCsv(page.request, "Bravo", authored.csvTwo);
}

test("overview lists Main once; A5 and B2 remain separate lots with scoped search, sets, and session retention @mobile", async ({
  page,
}, testInfo) => {
  const authored = await fixture(page);
  await ensureAuthoredPair(page, authored);

  const overviewResponse = await page.request.get("/api/collection/named/collections");
  const overview = await overviewResponse.json();
  expect(
    overview.collections.filter((entry: { displayName: string }) => entry.displayName === "Main collection"),
  ).toHaveLength(1);
  await page.goto("/#collection");
  const collections = collectionsRegion(page);
  await expect(collections.getByRole("heading", { name: "Main collection", exact: true })).toBeVisible();
  await expect(collections.getByRole("heading", { name: "Alpha", exact: true })).toBeVisible();
  await expect(collections.getByRole("heading", { name: "Bravo", exact: true })).toBeVisible();
  const mainCard = collections.getByRole("link", { name: "Main collection", exact: true });
  const alphaCard = collections.getByRole("link", { name: "Alpha", exact: true });
  await expect(mainCard).toHaveAttribute("href", `#collection/named/${authored.ids.main}`);
  await expect(alphaCard).toHaveAttribute("href", `#collection/named/${authored.ids.alpha}`);
  for (const card of [mainCard, alphaCard]) {
    await expect(card.locator("button, a")).toHaveCount(0);
  }
  await page.screenshot({ path: testInfo.outputPath("collections-overview.png"), fullPage: true });

  const [alphaResponse, bravoResponse, mainResponse] = await Promise.all([
    page.request.get(`/api/collection/named/collections/${authored.ids.alpha}?limit=60`),
    page.request.get(`/api/collection/named/collections/${authored.ids.bravo}?limit=60`),
    page.request.get(`/api/collection/named/collections/${authored.ids.main}?limit=60`),
  ]);
  const [alpha, bravo, main] = await Promise.all([alphaResponse.json(), bravoResponse.json(), mainResponse.json()]);
  expect(alpha.totalQuantity).toBe(5);
  expect(bravo.totalQuantity).toBe(2);
  expect(main.totalQuantity).toBe(0);
  expect(alpha.items).toHaveLength(1);
  expect(bravo.items).toHaveLength(1);
  expect(alpha.items[0].lotId).not.toBe(bravo.items[0].lotId);
  expect(alpha.items[0].printingId).toBe(authored.printingId);
  expect(bravo.items[0].printingId).toBe(authored.printingId);
  expect(
    (
      await page.request.get(`/api/collection/named/collections/${authored.ids.bravo}/lots/${alpha.items[0].lotId}`)
    ).status(),
  ).toBe(404);
  expect(
    (
      await page.request.get(
        `/api/collection/named/collections/${authored.ids.alpha}?limit=60&filters=${encodeURIComponent(JSON.stringify([{ kind: "language", value: "en" }]))}`,
      )
    ).status(),
  ).toBe(200);

  await alphaCard.focus();
  await expect(alphaCard).toBeFocused();
  await expect(alphaCard).toHaveCSS("outline-style", "solid");
  await page.keyboard.press("Enter");
  const explorer = page
    .locator(".collection-page")
    .filter({ has: page.getByRole("button", { name: "Card", exact: true }) });
  await expect(explorer.locator(".collection-quantity").first()).toHaveText("×5");
  await page.screenshot({ path: testInfo.outputPath("collection-detail.png"), fullPage: true });
  await explorer.getByLabel("Card name", { exact: true }).fill("Fixture Dawn");
  await expect(explorer.locator(".collection-card")).toHaveCount(1);
  await expect(explorer.getByText(authored.cardName, { exact: false }).first()).toBeVisible();
  await explorer.getByRole("button", { name: "Set", exact: true }).click();
  // The card search carries over and matches no set, so the list itself may be empty here.
  await expect(explorer.locator(".collection-result-count")).toHaveText(/sets? shown/);
  const authoredSetRead = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return url.pathname.endsWith("/sets") && url.searchParams.get("q") === authored.setCode;
  });
  await explorer.getByLabel("Set name or code", { exact: true }).fill(authored.setCode);
  await expect((await authoredSetRead).status()).toBe(200);
  const setOption = explorer.getByRole("button", { name: new RegExp(authored.setCode, "i") }).first();
  await expect(setOption).toBeVisible();
  await setOption.click();
  await expect(explorer.getByRole("button", { name: /Back to sets/ })).toBeVisible();
  await expect(explorer.getByText(authored.cardName, { exact: false }).first()).toBeVisible();
  await explorer.getByRole("button", { name: /Back to collections/ }).click();
  await collectionsRegion(page).getByRole("link", { name: "Alpha", exact: true }).click();
  await expect(explorer.getByRole("button", { name: /Back to sets/ })).toBeVisible();

  await explorer.getByRole("button", { name: /Back to sets/ }).click();
  await explorer.getByRole("button", { name: "Card", exact: true }).click();
  await expect(explorer.locator(".collection-card")).toHaveCount(1);
  let releaseFirstSetRead: (() => void) | undefined;
  let firstSetReadStarted: (() => void) | undefined;
  const firstSetReadFetched = new Promise<void>((resolve) => (firstSetReadStarted = resolve));
  await page.route(
    `**/api/collection/named/collections/${authored.ids.alpha}/sets**`,
    async (route) => {
      const response = await route.fetch();
      firstSetReadStarted?.();
      await new Promise<void>((resolve) => (releaseFirstSetRead = resolve));
      await route.fulfill({ response }).catch(() => undefined);
    },
    { times: 1 },
  );
  await explorer.getByRole("button", { name: "Set", exact: true }).click();
  await firstSetReadFetched;
  const setSearch = explorer.getByLabel("Set name or code", { exact: true });
  await setSearch.fill("no-authored-set-matches-this");
  const filteredSetResponse = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return url.pathname.endsWith("/sets") && url.searchParams.get("q") === "no-authored-set-matches-this";
  });
  await setSearch.press("Enter");
  await expect((await filteredSetResponse).status()).toBe(200);
  releaseFirstSetRead?.();
  await expect(explorer.locator(".collection-set-option")).toHaveCount(0);
  await expect(explorer.locator(".collection-result-count")).toContainText("0 of 0 sets shown");

  const dimensions = await page.evaluate(() => ({
    width: document.documentElement.clientWidth,
    scrollWidth: document.documentElement.scrollWidth,
  }));
  expect(dimensions.scrollWidth).toBeLessThanOrEqual(dimensions.width);
  const accessibility = await new AxeBuilder({ page }).include(".collection-page").analyze();
  expect(
    accessibility.violations.filter((violation) => violation.impact === "critical" || violation.impact === "serious"),
  ).toEqual([]);
  await page.keyboard.press("Tab");
  await expect(page.locator(":focus")).toBeVisible();
});

test("re-entering a binder from the collections list clears search while keeping the remembered sort, and browser Back keeps both", async ({
  page,
}) => {
  const authored = await fixture(page);
  await ensureAuthoredPair(page, authored);
  await page.goto("/#collection");
  await collectionsRegion(page).getByRole("link", { name: "Alpha", exact: true }).click();
  const explorer = visibleCollectionDetail(page);
  await expect(explorer.locator(".collection-card")).toHaveCount(1);
  const search = explorer.getByLabel("Card name", { exact: true });
  const sort = explorer.getByRole("combobox", { name: /Sort by/u });
  const direction = explorer.locator(".directory-direction");

  await search.fill("Fixture Dawn");
  await search.press("Enter");
  await expect(explorer.locator(".collection-card")).toHaveCount(1);
  await sort.selectOption("quantity");
  await expect(direction).toHaveAttribute("aria-label", "Sort descending");
  await direction.click();
  await expect(direction).toHaveAttribute("aria-label", "Sort ascending");
  await direction.click();
  await expect(direction).toHaveAttribute("aria-label", "Sort descending");
  await expect(explorer.getByText("Searching…", { exact: true })).toBeHidden();

  // A tab switch and browser Back are not a binder-list entry: keep this visit.
  await page.getByRole("link", { name: "Cards", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Browse every card", exact: true })).toBeVisible();
  await page.goBack();
  await expect(detailTitle(page)).toHaveText("Alpha");
  await expect(search).toHaveValue("Fixture Dawn");
  await expect(sort).toHaveValue("quantity");
  await expect(direction).toHaveAttribute("aria-label", "Sort descending");

  // Opening the same binder from the list starts a fresh visit: empty search, remembered sort.
  await page.getByRole("button", { name: /Back to collections/ }).click();
  await expect(collectionsRegion(page)).toBeVisible();
  await collectionsRegion(page).getByRole("link", { name: "Alpha", exact: true }).click();
  await expect(detailTitle(page)).toHaveText("Alpha");
  await expect(search).toHaveValue("");
  await expect(sort).toHaveValue("quantity");
  await expect(direction).toHaveAttribute("aria-label", "Sort descending");
  await expect(explorer.locator(".collection-card")).toHaveCount(1);
});

test("binder header shows its count, Breakdown and three dots; Breakdown opens this binder's charts above the search", async ({
  page,
}, testInfo) => {
  const authored = await fixture(page);
  await ensureAuthoredPair(page, authored);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`/#collection/named/${authored.ids.alpha}`);
  await expect(detailTitle(page)).toHaveText("Alpha");
  const detail = visibleCollectionDetail(page);
  const header = detail.locator(".collection-detail-header");
  const actions = detail.locator(".collection-binder-header-actions");
  const count = actions.locator(".collection-binder-count");
  const breakdown = actions.getByRole("button", { name: "Breakdown", exact: true });
  const menu = actions.getByRole("button", { name: "Alpha options", exact: true });
  await expect(count).toHaveText("5 cards");
  await expect(breakdown).toHaveClass(/secondary-button/u);
  await expect(breakdown).toHaveAttribute("aria-expanded", "false");
  await expect(menu).toBeVisible();
  await expect(detail.locator(".directory-count")).toHaveCount(0);
  const boxes = await Promise.all([count.boundingBox(), breakdown.boundingBox(), menu.boundingBox()]);
  expect(boxes.every(Boolean)).toBe(true);
  expect(boxes[0]!.x + boxes[0]!.width).toBeLessThanOrEqual(boxes[1]!.x + 1);
  expect(boxes[1]!.x + boxes[1]!.width).toBeLessThanOrEqual(boxes[2]!.x + 1);
  await page.screenshot({ path: testInfo.outputPath("binder-breakdown-closed.png") });

  const responsePromise = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return (
      url.pathname === "/api/collection/named/overview-breakdown" &&
      url.searchParams.get("collectionId") === authored.ids.alpha
    );
  });
  await breakdown.focus();
  await page.keyboard.press("Enter");
  const response = await responsePromise;
  expect(response.status()).toBe(200);
  expect((await response.json()).registeredDecks).toEqual([]);
  await expect(breakdown).toHaveAttribute("aria-expanded", "true");
  await expect(breakdown).toBeFocused();
  const panel = detail.locator(`#collection-named-${authored.ids.alpha}-breakdown`);
  await expect(panel).toBeVisible();
  await expect(panel.getByRole("region", { name: "Color", exact: true })).toBeVisible();
  await expect(panel.getByRole("region", { name: "Type", exact: true })).toBeVisible();
  await expect(panel.getByRole("region", { name: "Rarity", exact: true })).toBeVisible();
  const headerBox = (await header.boundingBox())!;
  const panelBox = (await panel.boundingBox())!;
  const searchBox = (await detail.locator(".collection-search-panel").boundingBox())!;
  expect(panelBox.y).toBeGreaterThanOrEqual(headerBox.y + headerBox.height - 1);
  expect(panelBox.y + panelBox.height).toBeLessThanOrEqual(searchBox.y + 1);
  expect(panelBox.width).toBeGreaterThanOrEqual(1180);
  expect(await panel.evaluate((element) => getComputedStyle(element).position)).not.toBe("sticky");
  await page.screenshot({ path: testInfo.outputPath("binder-breakdown-open.png") });

  await page.keyboard.press("Enter");
  await expect(breakdown).toHaveAttribute("aria-expanded", "false");
  await expect(panel).toBeHidden();
  await expect(breakdown).toBeFocused();

  const search = detail.getByLabel("Card name", { exact: true });
  await search.fill("Fixture Dawn");
  await search.press("Enter");
  await expect(detail.locator(".directory-count")).toHaveText("5 of 5 cards");
  await detail.getByRole("button", { name: "Clear collection search", exact: true }).click();
  await expect(detail.locator(".directory-count")).toHaveCount(0);
});

test("warm overview keeps cached named summaries, revalidates physical locations on each visible return and reloads named once after invalidation", async ({
  page,
}) => {
  const authored = await fixture(page);
  await ensureAuthoredPair(page, authored);

  let namedReads = 0;
  let physicalReads = 0;
  let legacyReads = 0;
  let holdNamedRefresh = false;
  let failNamedRefresh = false;
  let releaseNamedRefresh: (() => void) | undefined;
  let refreshStartedResolve: (() => void) | undefined;
  const refreshStarted = new Promise<void>((resolve) => (refreshStartedResolve = resolve));

  await page.route("**/api/collection/named/collections", async (route) => {
    namedReads += 1;
    if (failNamedRefresh) {
      failNamedRefresh = false;
      await route.fulfill({ status: 500, json: { error: "Authored refresh failure" } });
      return;
    }
    if (!holdNamedRefresh) {
      await route.continue();
      return;
    }
    holdNamedRefresh = false;
    const response = await route.fetch();
    refreshStartedResolve?.();
    await new Promise<void>((resolve) => (releaseNamedRefresh = resolve));
    await route.fulfill({ response }).catch(() => undefined);
  });
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname === "/api/physical/locations") physicalReads += 1;
    if (
      url.pathname === "/api/collection" &&
      url.searchParams.get("offset") === "0" &&
      url.searchParams.get("limit") === "1"
    )
      legacyReads += 1;
  });

  await page.goto("/#cards");
  await expect(page.getByRole("heading", { name: "Browse every card", exact: true })).toBeVisible();
  await page.getByRole("link", { name: "Decks", exact: true }).click();
  await expect(page.getByRole("link", { name: "Decks", exact: true })).toHaveClass(/nav-active/);
  // Lazy: no overview aggregate reads before the first real overview visit.
  expect(namedReads).toBe(0);
  expect(physicalReads).toBe(0);

  await page.getByRole("link", { name: "Collections", exact: true }).click();
  const overview = page.locator(".collection-overview");
  const collections = collectionsRegion(page);
  await expect(collections.getByRole("heading", { name: "Alpha", exact: true })).toBeVisible();
  await expect.poll(() => namedReads).toBe(1);
  await expect.poll(() => physicalReads).toBe(1);
  expect(legacyReads).toBe(0);
  const warmNamed = namedReads;
  const warmPhysical = physicalReads;

  for (const tab of ["Cards", "Decks", "Collections"] as const) {
    await page.getByRole("link", { name: tab, exact: true }).click();
    await expect(page.getByRole("link", { name: tab, exact: true })).toHaveClass(/nav-active/);
  }
  await expect(collections.getByRole("heading", { name: "Alpha", exact: true })).toBeVisible();
  await page.waitForTimeout(150);
  await expect.poll(() => physicalReads).toBe(warmPhysical + 1);
  const afterFirstReturn = physicalReads;
  expect(namedReads).toBe(warmNamed);
  expect(physicalReads, "one physical revalidation per visible return").toBe(warmPhysical + 1);

  // A scoped detail must not trigger hidden named, physical or legacy Main reads.
  await collections.getByRole("link", { name: "Alpha", exact: true }).click();
  await expect(detailTitle(page)).toHaveText("Alpha");
  await page.waitForTimeout(150);
  expect(namedReads).toBe(warmNamed);
  expect(physicalReads, "no physical read while a scoped detail is visible").toBe(afterFirstReturn);
  expect(legacyReads).toBe(0);

  for (const tab of ["Cards", "Decks", "Collections"] as const) {
    await page.getByRole("link", { name: tab, exact: true }).click();
    await expect(page.getByRole("link", { name: tab, exact: true })).toHaveClass(/nav-active/);
  }
  await expect(collections.getByRole("heading", { name: "Alpha", exact: true })).toBeVisible();
  await page.waitForTimeout(150);
  await expect.poll(() => physicalReads).toBe(afterFirstReturn + 1);
  const afterDetailReturn = physicalReads;
  expect(namedReads).toBe(warmNamed);
  expect(physicalReads, "the detail round trip adds exactly one visible-return read").toBe(afterFirstReturn + 1);
  expect(legacyReads).toBe(0);

  // Renaming from the scoped detail invalidates the warm overview, but no read
  // runs while the detail is still the visible screen.
  await collections.getByRole("link", { name: "Alpha", exact: true }).click();
  await expect(detailTitle(page)).toHaveText("Alpha");
  await page.getByRole("button", { name: "Rename", exact: true }).click();
  const rename = page.locator(".collection-rename-form");
  await rename.getByLabel("Collection name").fill("Warm Alpha");
  await rename.getByRole("button", { name: "Save" }).click();
  await expect(detailTitle(page)).toHaveText("Warm Alpha");
  await page.waitForTimeout(150);
  expect(namedReads).toBe(warmNamed);
  expect(physicalReads, "renaming while hidden does not read physical locations").toBe(afterDetailReturn);

  // A slow invalidation keeps the verified list visible instead of blanking it.
  holdNamedRefresh = true;
  await page.getByRole("button", { name: /Back to collections/ }).click();
  await refreshStarted;
  const warmCollections = collectionsRegion(page);
  await expect(warmCollections.getByRole("heading", { name: "Alpha", exact: true })).toBeVisible();
  // #317 removed the updating caption; the held response must still leave the verified quantities visible.
  await expect(warmCollections.getByRole("link", { name: "Alpha", exact: true })).toContainText("5 Cards");
  await expect(overview.getByText("Loading your collections…", { exact: true })).toHaveCount(0);
  releaseNamedRefresh?.();
  await expect(warmCollections.getByRole("heading", { name: "Warm Alpha", exact: true })).toBeVisible();
  expect(namedReads).toBe(warmNamed + 1);
  await expect.poll(() => physicalReads).toBe(afterDetailReturn + 1);
  const afterInvalidationReturn = physicalReads;
  expect(legacyReads).toBe(0);

  // A failed refresh is explicit; cached quantities are not re-served as fresh.
  await warmCollections.getByRole("link", { name: "Warm Alpha", exact: true }).click();
  await expect(detailTitle(page)).toHaveText("Warm Alpha");
  await page.getByRole("button", { name: "Rename", exact: true }).click();
  const failedRename = page.locator(".collection-rename-form");
  await failedRename.getByLabel("Collection name").fill("Warm Alpha Failed");
  await failedRename.getByRole("button", { name: "Save" }).click();
  await expect(detailTitle(page)).toHaveText("Warm Alpha Failed");
  failNamedRefresh = true;
  await page.getByRole("button", { name: /Back to collections/ }).click();
  const namedError = overview.getByRole("alert").filter({ hasText: "Could not load collections" });
  await expect(namedError).toContainText("Could not load collections");
  await expect(namedError).toContainText("Authored refresh failure");
  await expect(overview.getByRole("heading", { name: "Warm Alpha", exact: true })).toHaveCount(0);
  await expect(overview.getByText("Loading your collections…", { exact: true })).toHaveCount(0);
  await expect.poll(() => physicalReads).toBe(afterInvalidationReturn + 1);
  expect(physicalReads, "physical revalidation is independent of the failed named refresh").toBe(
    afterInvalidationReturn + 1,
  );
  await namedError.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(collectionsRegion(page).getByRole("heading", { name: "Warm Alpha Failed", exact: true })).toBeVisible();
  expect(legacyReads).toBe(0);
});

test("warm overview keeps cached summaries through a service outage and revalidates once after recovery", async ({
  page,
}) => {
  const authored = await fixture(page);
  await ensureAuthoredPair(page, authored);

  let namedReads = 0;
  let physicalReads = 0;
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname === "/api/collection/named/collections") namedReads += 1;
    if (url.pathname === "/api/physical/locations") physicalReads += 1;
  });

  await page.goto("/#collection");
  const overview = page.locator(".collection-overview");
  const collections = collectionsRegion(page);
  await expect(collections.getByRole("heading", { name: "Alpha", exact: true })).toBeVisible();
  await expect.poll(() => namedReads).toBe(1);
  await expect.poll(() => physicalReads).toBe(1);
  const warmNamed = namedReads;
  const warmPhysical = physicalReads;

  let outage = true;
  let heldHealth = false;
  let releaseHealth: (() => void) | undefined;
  await page.route("**/api/health", async (route) => {
    if (outage) return route.fulfill({ status: 503, json: { error: "Authored service outage" } });
    const response = await route.fetch();
    heldHealth = true;
    await new Promise<void>((resolve) => (releaseHealth = resolve));
    await route.fulfill({ response }).catch(() => undefined);
  });

  // Leaving the overview forces the shell to re-read health and observe the outage.
  await page.getByRole("link", { name: "Decks", exact: true }).click();
  await expect(page.locator(".service-state")).toHaveClass(/service-state--offline/);
  expect(namedReads).toBe(warmNamed);
  expect(physicalReads).toBe(warmPhysical);

  // The warm list paints from cache while the recovery health read is pending;
  // neither summary is re-read until the shell observes service recovery.
  outage = false;
  await page.getByRole("link", { name: "Collections", exact: true }).click();
  await expect(collections.getByRole("heading", { name: "Alpha", exact: true })).toBeVisible();
  await expect(overview.getByText("Loading your collections…", { exact: true })).toHaveCount(0);
  await expect.poll(() => heldHealth).toBe(true);
  expect(namedReads).toBe(warmNamed);
  expect(physicalReads).toBe(warmPhysical);

  releaseHealth?.();
  await expect.poll(() => namedReads).toBe(warmNamed + 1);
  await expect.poll(() => physicalReads).toBe(warmPhysical + 1);
  await expect(collections.getByRole("heading", { name: "Alpha", exact: true })).toBeVisible();
});

test("legacy Main aggregate retries after the overview is hidden mid-read", async ({ page }) => {
  let metadataReads = 0;
  let mainReads = 0;
  let releaseMain: (() => void) | undefined;
  let mainStartedResolve: (() => void) | undefined;
  const mainStarted = new Promise<void>((resolve) => (mainStartedResolve = resolve));
  const legacyReview = {
    activeSnapshotId: "80000000-0000-4000-8000-000000000001",
    totalQuantity: 3,
    currentValue: { state: "unknown", reason: "no-known-prices", pricedLots: 0, pricedQuantity: 0 },
  };
  await page.route("**/api/collection/named/collections", async (route) => {
    metadataReads += 1;
    await route.fulfill({ json: { state: "unavailable", reason: "named-collection-metadata-absent" } });
  });
  await page.route(/\/api\/collection\?offset=0&limit=1/u, async (route) => {
    mainReads += 1;
    if (mainReads === 1) {
      mainStartedResolve?.();
      await new Promise<void>((resolve) => (releaseMain = resolve));
      await route.fulfill({ json: legacyReview }).catch(() => undefined);
      return;
    }
    await route.fulfill({ json: legacyReview });
  });

  await page.goto("/#cards");
  await page.getByRole("link", { name: "Collections", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Main collection", exact: true })).toBeVisible();
  await mainStarted;
  await expect(page.getByText("Loading totals…", { exact: true })).toBeVisible();

  await page.getByRole("link", { name: "Decks", exact: true }).click();
  await expect(page.getByRole("link", { name: "Decks", exact: true })).toHaveClass(/nav-active/);
  releaseMain?.();
  await page.getByRole("link", { name: "Collections", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Main collection", exact: true })).toBeVisible();
  await expect(page.getByText("3 Cards", { exact: true })).toBeVisible();
  await expect.poll(() => mainReads).toBe(2);
  expect(metadataReads).toBe(2);
});

test("overview reports unknown, partial, and full value coverage and fits large totals on narrow screens @mobile", async ({
  page,
}, testInfo) => {
  const authored = await fixture(page);
  await ensureAuthoredPair(page, authored);
  // These are authored rows in data/fixtures/scryfall-bulk/all-cards.jsonl: the
  // token printing has no price, while the foil fixture printing has a known price.
  const unpricedPrintingId = "20000000-0000-4000-8000-000000000003";
  const runSuffix = `${testInfo.project.name} ${Date.now()}`;
  const unknownName = `Unknown ${runSuffix}`;
  const unknownCollectionId = await applyAuthoredNewCsv(
    page.request,
    unknownName,
    `scryfall_id,quantity,finish\n${unpricedPrintingId},2,nonfoil\n`,
  );
  const partialName = `Partial ${runSuffix}`;
  const partialCollectionId = await applyAuthoredNewCsv(
    page.request,
    partialName,
    `scryfall_id,quantity,finish\n${authored.printingId},5,foil\n${unpricedPrintingId},2,nonfoil\n`,
  );
  const largeNameSuffix = runSuffix.replace(/[^A-Za-z0-9]/gu, "");
  const largeName = `${"L".repeat(100 - largeNameSuffix.length)}${largeNameSuffix}`;
  const largeCollectionId = await applyAuthoredNewCsv(
    page.request,
    largeName,
    `scryfall_id,quantity,finish\n${authored.printingId},1000000,foil\n`,
  );

  const overviewResponse = await page.request.get("/api/collection/named/collections");
  expect(overviewResponse.ok()).toBeTruthy();
  const overview = await overviewResponse.json();
  const summaryFor = (collectionId: string) =>
    overview.collections.find((entry: { collectionId: string }) => entry.collectionId === collectionId);
  const fullValue = summaryFor(authored.ids.alpha);
  const unknownValue = summaryFor(unknownCollectionId);
  const partialValue = summaryFor(partialCollectionId);
  const largeValue = summaryFor(largeCollectionId);
  expect(fullValue.currentValue).toMatchObject({ state: "known", pricedQuantity: 5 });
  expect(unknownValue.currentValue).toMatchObject({ state: "unknown", pricedQuantity: 0 });
  expect(partialValue.currentValue).toMatchObject({ state: "known", pricedQuantity: 5 });
  expect(partialValue.totalQuantity).toBe(7);
  expect(largeValue.totalQuantity).toBe(1_000_000);
  expect(largeValue.currentValue).toMatchObject({ state: "known", pricedQuantity: 1_000_000 });

  await page.setViewportSize({ width: 320, height: 820 });
  await page.goto("/#collection");
  const collections = collectionsRegion(page);
  const fullEntry = collections
    .locator(".collection-overview-entry")
    .filter({ has: page.getByRole("heading", { name: "Alpha", exact: true }) });
  const unknownEntry = collections
    .locator(".collection-overview-entry")
    .filter({ has: page.getByRole("heading", { name: unknownName, exact: true }) });
  const partialEntry = collections
    .locator(".collection-overview-entry")
    .filter({ has: page.getByRole("heading", { name: partialName, exact: true }) });
  const largeEntry = collections
    .locator(".collection-overview-entry")
    .filter({ has: page.getByRole("heading", { name: largeName, exact: true }) });

  await expect(fullEntry.locator(".collection-overview-summary")).toContainText("5 Cards");
  await expect(fullEntry.getByLabel("Current collection value")).toContainText(
    new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(
      Number(fullValue.currentValue.amount),
    ),
  );
  await expect(fullEntry).toHaveAttribute("title", /5 owned cards.*5 of 5 cards priced/i);
  await expect(unknownEntry.locator(".collection-overview-summary")).toContainText("2 Cards");
  await expect(unknownEntry.getByLabel("Current collection value")).toHaveText("Unknown");
  await expect(unknownEntry.locator(".collection-overview-coverage")).toHaveCount(0);
  await expect(partialEntry.locator(".collection-overview-summary")).toContainText("7 Cards");
  await expect(partialEntry.getByLabel("Current collection value")).toContainText(
    new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(
      Number(partialValue.currentValue.amount),
    ),
  );
  await expect(partialEntry.locator(".collection-overview-coverage")).toHaveCount(0);
  await expect(largeEntry.getByRole("heading", { name: largeName, exact: true })).toBeVisible();
  await expect(largeEntry.locator(".collection-overview-summary")).toContainText("1,000,000 Cards");
  await expect(largeEntry.getByLabel("Current collection value")).toContainText(
    new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(
      Number(largeValue.currentValue.amount),
    ),
  );
  for (const entry of [fullEntry, unknownEntry, partialEntry, largeEntry]) {
    await expect(entry).not.toContainText(/Inventory rows|\bPrice\b/i);
    await expect(entry).toHaveAttribute("href", /^#collection\/named\/[0-9a-f-]+$/u);
    await expect(entry.locator("button, a")).toHaveCount(0);
    expect(await entry.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
  }
  await fullEntry.focus();
  await expect(fullEntry).toHaveCSS("outline-style", "solid");
  const dimensions = await page.evaluate(() => ({
    width: document.documentElement.clientWidth,
    scrollWidth: document.documentElement.scrollWidth,
  }));
  expect(dimensions.scrollWidth).toBeLessThanOrEqual(dimensions.width);
});

test("collection detail downloads the verified A or B collection directly with exact CSV bytes @mobile", async ({
  page,
}) => {
  const authored = await fixture(page);
  await ensureAuthoredPair(page, authored);
  // Give both exported collections known lot attributes to prove they survive the
  // neutral CSV round trip; no ManaBox ID is exported or required.
  await applyAuthoredCsv(
    page.request,
    authored.ids.alpha,
    authoredManaboxCsv(authored.englishPrintingId, 5, "fixture-alpha"),
  );
  await applyAuthoredCsv(
    page.request,
    authored.ids.bravo,
    authoredManaboxCsv(authored.englishPrintingId, 2, "fixture-bravo"),
  );
  await page.setViewportSize({ width: 320, height: 820 });
  const exportRequests: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname.endsWith("/export.csv") || url.pathname.endsWith("/export.txt")) {
      exportRequests.push(`${url.pathname}${url.search}`);
    }
  });

  await page.goto(`/#collection/named/${authored.ids.alpha}`);
  await expect(detailTitle(page)).toHaveText("Alpha");
  const alphaDetail = visibleCollectionDetail(page);
  const trigger = detailBinderMenuTrigger(page);
  await expect(trigger).toBeVisible();
  await expect(alphaDetail.locator(".collection-search-panel .collection-export-action")).toHaveCount(0);
  await expect(alphaDetail.getByRole("button", { name: "Export collection", exact: true })).toHaveCount(0);
  await expect(alphaDetail.getByRole("dialog", { name: "Export collection", exact: true })).toHaveCount(0);
  await expect(alphaDetail.getByRole("combobox", { name: "CSV format" })).toHaveCount(0);
  await expect(alphaDetail.getByRole("button", { name: /Export CSV|Portable CSV/ })).toHaveCount(0);

  const alphaCsvPath = `/api/collection/named/collections/${authored.ids.alpha}/export.csv?format=generic-collection-csv`;
  const alphaCsvResponse = await page.request.get(alphaCsvPath);
  expect(
    alphaCsvResponse.ok(),
    `Named Alpha CSV returned ${alphaCsvResponse.status()}: ${await alphaCsvResponse.text()}`,
  ).toBeTruthy();
  expect(alphaCsvResponse.headers()["x-mtg-tool-export-format"]).toBe("generic-collection-csv");
  const alphaCsv = await alphaCsvResponse.text();
  expect(alphaCsv).toContain(
    "Name,Set code,Set name,Collector number,Foil,Rarity,Quantity,Scryfall ID,Purchase price,Condition,Language,Purchase price currency,Added,text_encoding",
  );
  expect(alphaCsv).not.toContain("ManaBox ID");
  expect(alphaCsv).not.toContain("fixture-alpha");
  expect(alphaCsv).toContain("Fixture Dawn // Fixture Dusk");
  expect(alphaCsv).toContain("TST,Test Fixture Set,002a");
  expect(alphaCsv.trim().split("\r\n")[1]!.split(",")[6]).toBe("5");

  // Opening the binder menu alone performs no read; choosing Export downloads directly.
  const alphaMenu = await openBinderMenu(page);
  expect(exportRequests, "no export request before Export is chosen").toEqual([]);
  await page.waitForTimeout(150);
  expect(exportRequests).toEqual([]);
  const alphaCsvDownloadEvent = page.waitForEvent("download");
  await alphaMenu.getByRole("button", { name: "Export", exact: true }).click();
  const alphaCsvDownload = await alphaCsvDownloadEvent;
  expect(alphaCsvDownload.suggestedFilename()).toBe("Alpha.csv");
  expect(await readFile((await alphaCsvDownload.path())!, "utf8")).toBe(alphaCsv);
  await expect(page.locator(".deck-message")).toContainText("Downloaded Alpha CSV.");
  expect(exportRequests).toEqual([alphaCsvPath]);

  // Opening B creates its own verified target; A's path and bytes never reappear.
  await page.getByRole("button", { name: /Back to collections/ }).click();
  await expect(collectionsRegion(page)).toBeVisible();
  await page.getByRole("link", { name: "Bravo", exact: true }).click();
  await expect(detailTitle(page)).toHaveText("Bravo");
  await expect(detailBinderMenuTrigger(page)).toBeVisible();
  await expect(
    visibleCollectionDetail(page).getByRole("button", { name: "Export collection", exact: true }),
  ).toHaveCount(0);

  const bravoCsvPath = `/api/collection/named/collections/${authored.ids.bravo}/export.csv?format=generic-collection-csv`;
  const bravoCsvResponse = await page.request.get(bravoCsvPath);
  expect(
    bravoCsvResponse.ok(),
    `Named Bravo CSV returned ${bravoCsvResponse.status()}: ${await bravoCsvResponse.text()}`,
  ).toBeTruthy();
  expect(bravoCsvResponse.headers()["x-mtg-tool-export-format"]).toBe("generic-collection-csv");
  const bravoCsv = await bravoCsvResponse.text();
  expect(bravoCsv).not.toBe(alphaCsv);
  expect(bravoCsv).not.toContain("fixture-bravo");
  expect(bravoCsv.trim().split("\r\n")[1]!.split(",")[6]).toBe("2");
  const bravoDownload = await downloadCollectionExport(page);
  expect(bravoDownload.suggestedFilename()).toBe("Bravo.csv");
  expect(await readFile((await bravoDownload.path())!, "utf8")).toBe(bravoCsv);
  await expect(page.locator(".deck-message")).toContainText("Downloaded Bravo CSV.");
  expect(exportRequests).toEqual([alphaCsvPath, bravoCsvPath]);

  // The compact detail header stays inside the narrow viewport without a
  // horizontal document overflow.
  const dimensions = await page.evaluate(() => ({
    viewportWidth: document.documentElement.clientWidth,
    scrollWidth: document.documentElement.scrollWidth,
  }));
  expect(dimensions.scrollWidth).toBeLessThanOrEqual(dimensions.viewportWidth);
  await expect(visibleCollectionDetail(page).getByRole("alert")).toHaveCount(0);
});
test("manual empty collection exports valid Text and CSV without requiring an active head", async ({ page }) => {
  const authored = await fixture(page);
  const detailResponse = await page.request.get(`/api/collection/named/collections/${authored.ids.manual}?limit=1`);
  expect(detailResponse.ok(), await detailResponse.text()).toBeTruthy();
  const detail = await detailResponse.json();
  expect(detail.collectionId).toBe(authored.ids.manual);
  expect(detail.kind).toBe("manual");
  expect(detail.activeSnapshotId).toBeNull();
  expect(detail.totalQuantity).toBe(0);

  await page.goto(`/#collection/named/${authored.ids.manual}`);
  await expect(detailTitle(page)).toHaveText("Manual");
  const manualDetail = visibleCollectionDetail(page);
  await expect(detailBinderMenuTrigger(page)).toBeVisible();
  await expect(manualDetail.getByRole("combobox", { name: "CSV format" })).toHaveCount(0);

  const csvPath = `/api/collection/named/collections/${authored.ids.manual}/export.csv?format=generic-collection-csv`;
  const csvResponse = await page.request.get(csvPath);
  expect(csvResponse.ok(), await csvResponse.text()).toBeTruthy();
  expect(csvResponse.headers()["x-mtg-tool-export-format"]).toBe("generic-collection-csv");
  const csv = await csvResponse.text();
  expect(csv.trim().split("\r\n")).toHaveLength(1);
  const csvDownload = await downloadCollectionExport(page);
  expect(csvDownload.suggestedFilename()).toBe("Manual.csv");
  expect(await readFile((await csvDownload.path())!, "utf8")).toBe(csv);
  await expect(page.locator(".deck-message")).toContainText("Downloaded Manual CSV.");
  await expect(manualDetail.getByRole("alert")).toHaveCount(0);
});

test("a failed collection export reports the exact error and never creates a file @mobile", async ({ page }) => {
  const authored = await fixture(page);
  await page.goto(`/#collection/named/${authored.ids.alpha}`);
  await expect(detailBinderMenuTrigger(page)).toBeVisible();
  let requests = 0;
  let requestedFormat: string | null = null;
  let downloads = 0;
  page.on("download", () => downloads++);
  await page.route(exportRequestPattern(authored.ids.alpha), (route) => {
    requests += 1;
    requestedFormat = new URL(route.request().url()).searchParams.get("format");
    return route.fulfill({ status: 409, json: { error: "Authored export refusal" } });
  });

  await openBinderMenu(page);
  await binderExportAction(page).click();
  const exportToast = page.locator(".deck-message");
  await expect(exportToast).toHaveAttribute("role", "alert");
  await expect(exportToast).toContainText("Authored export refusal");
  // The fixed toast stays pinned to the viewport bottom-right, not the page.
  expect(await exportToast.evaluate((element) => getComputedStyle(element).position)).toBe("fixed");
  const toastBox = (await exportToast.boundingBox())!;
  const viewport = page.viewportSize()!;
  const toastOffsets = await exportToast.evaluate((element) => {
    const computed = getComputedStyle(element);
    return { right: parseFloat(computed.right), bottom: parseFloat(computed.bottom) };
  });
  expect(viewport.width - (toastBox.x + toastBox.width), "the toast hugs the right edge").toBeCloseTo(
    toastOffsets.right,
    0,
  );
  expect(viewport.height - (toastBox.y + toastBox.height), "the toast hugs the bottom edge").toBeCloseTo(
    toastOffsets.bottom,
    0,
  );
  expect(requestedFormat, "the binder CSV is the neutral collection CSV").toBe("generic-collection-csv");
  expect(requests).toBe(1);
  expect(downloads, "an error response must not become a downloadable blob").toBe(0);
  await expect(page.getByRole("dialog", { name: "Export collection", exact: true })).toHaveCount(0);
  await exportToast.getByRole("button", { name: "Dismiss" }).click();
  await expect(exportToast).toHaveCount(0);
});

test("repeated Export clicks during one pending collection export send one request and one download", async ({
  page,
}) => {
  const authored = await fixture(page);
  await page.goto(`/#collection/named/${authored.ids.alpha}`);
  await expect(detailBinderMenuTrigger(page)).toBeVisible();
  const content = "quantity,name\r\n1,Fixture Card\r\n";
  let requests = 0;
  let releaseExport: (() => void) | undefined;
  await page.route(exportRequestPattern(authored.ids.alpha), async (route) => {
    requests += 1;
    await new Promise<void>((resolve) => {
      releaseExport = resolve;
    });
    await route.fulfill({ contentType: "text/csv; charset=utf-8", body: content }).catch(() => undefined);
  });

  const downloadEvent = page.waitForEvent("download");
  await openBinderMenu(page);
  await binderExportAction(page).click();
  await expect.poll(() => requests).toBe(1);
  const trigger = detailBinderMenuTrigger(page);
  await expect(trigger).toBeVisible();
  await expect(trigger).toBeEnabled();
  await expect(trigger).toBeFocused();
  // A second Export click while the first is pending is ignored by the single-flight guard.
  await openBinderMenu(page);
  await binderExportAction(page).click();
  await page.waitForTimeout(150);
  expect(requests, "a pending click cannot start another export").toBe(1);
  releaseExport?.();
  releaseExport = undefined;
  const download = await downloadEvent;
  expect(await readFile((await download.path())!, "utf8")).toBe(content);
  await page.waitForTimeout(250);
  expect(requests, "a repeated click cannot start a second export").toBe(1);
  await expect(page.locator(".deck-message")).toContainText("Downloaded Alpha CSV.");
});

test("unknown, stale and malformed detail identity cannot expose a collection export", async ({ page }) => {
  const authored = await fixture(page);
  const unknownId = "00000000-0000-4000-8000-0000000000ff";
  const unknownResponse = await page.request.get(`/api/collection/named/collections/${unknownId}?limit=1`);
  expect(unknownResponse.status()).toBe(404);
  await page.goto(`/#collection/named/${unknownId}`);
  const unknownDetail = visibleCollectionDetail(page);
  await expect(unknownDetail.locator(".collection-notice--error")).toContainText("Named collection not found");
  await expect(unknownDetail.locator(".binder-box-menu")).toHaveCount(0);
  await expect(unknownDetail.getByRole("button", { name: "Export collection", exact: true })).toHaveCount(0);
  await expect(page.getByRole("dialog", { name: "Export collection", exact: true })).toHaveCount(0);
  await expect(unknownDetail.getByRole("combobox", { name: "CSV format" })).toHaveCount(0);

  let mode: "stale" | "missing" = "stale";
  await page.route(namedDetailRequestPattern(authored.ids.alpha), async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    if (mode === "stale") body.collectionId = authored.ids.bravo;
    else delete body.collectionId;
    return route.fulfill({ response, json: body });
  });

  await page.goto(`/#collection/named/${authored.ids.alpha}`);
  await expect(visibleCollectionDetail(page).locator(".collection-notice--error")).toContainText(
    "does not match the requested one",
  );
  await expect(visibleCollectionDetail(page).locator(".binder-box-menu")).toHaveCount(0);
  await expect(
    visibleCollectionDetail(page).getByRole("button", { name: "Export collection", exact: true }),
  ).toHaveCount(0);
  await expect(page.getByRole("dialog", { name: "Export collection", exact: true })).toHaveCount(0);
  await expect(visibleCollectionDetail(page).getByRole("combobox", { name: "CSV format" })).toHaveCount(0);

  mode = "missing";
  await page.reload();
  await expect(visibleCollectionDetail(page).locator(".collection-notice--error")).toContainText(
    "does not match the requested one",
  );
  await expect(visibleCollectionDetail(page).locator(".binder-box-menu")).toHaveCount(0);
  await expect(
    visibleCollectionDetail(page).getByRole("button", { name: "Export collection", exact: true }),
  ).toHaveCount(0);
});

test("a held export for A cannot download after navigating to B or the overview", async ({ page }) => {
  const authored = await fixture(page);
  await ensureAuthoredPair(page, authored);
  let requests = 0;
  let downloads = 0;
  let releaseExport: (() => void) | undefined;
  page.on("download", () => downloads++);
  const holdExport = async (route: Route) => {
    requests += 1;
    await new Promise<void>((resolve) => {
      releaseExport = resolve;
    });
    await route
      .fulfill({
        contentType: "text/csv; charset=utf-8",
        body: "authored-alpha\r\n",
      })
      .catch(() => undefined);
  };
  await page.route(exportRequestPattern(authored.ids.alpha), holdExport);

  await page.goto(`/#collection/named/${authored.ids.alpha}`);
  await expect(detailBinderMenuTrigger(page)).toBeVisible();
  await openBinderMenu(page);
  await binderExportAction(page).click();
  await expect.poll(() => requests).toBe(1);

  // A becomes hidden before its response arrives; B's own export is independent.
  await page.getByRole("button", { name: /Back to collections/ }).click();
  await expect(collectionsRegion(page)).toBeVisible();
  await page.getByRole("link", { name: "Bravo", exact: true }).click();
  await expect(detailTitle(page)).toHaveText("Bravo");
  await expect(detailBinderMenuTrigger(page)).toBeVisible();
  releaseExport?.();
  await page.waitForTimeout(500);
  expect(downloads, "the superseded A response cannot download onto B").toBe(0);

  // The same applies when A is hidden by the overview instead of another scope.
  await page.getByRole("button", { name: /Back to collections/ }).click();
  await expect(page.getByRole("link", { name: "Alpha", exact: true })).toBeVisible();
  await page.getByRole("link", { name: "Alpha", exact: true }).click();
  await expect(detailTitle(page)).toHaveText("Alpha");
  await openBinderMenu(page);
  await binderExportAction(page).click();
  await expect.poll(() => requests).toBe(2);
  await page.getByRole("button", { name: /Back to collections/ }).click();
  await expect(collectionsRegion(page)).toBeVisible();
  releaseExport?.();
  await page.waitForTimeout(500);
  expect(downloads, "the superseded A CSV response cannot download onto the overview").toBe(0);
});

test("the binder menu Export is focused, cancellable, and reads nothing before Export is chosen", async ({ page }) => {
  const authored = await fixture(page);
  await page.goto(`/#collection/named/${authored.ids.alpha}`);
  await expect(detailTitle(page)).toHaveText("Alpha");
  const requests: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname.endsWith("/export.csv") || url.pathname.endsWith("/export.txt")) {
      requests.push(`${url.pathname}${url.search}`);
    }
  });

  const trigger = detailBinderMenuTrigger(page);
  await trigger.focus();
  await expect(trigger).toBeFocused();
  const panel = await openBinderMenu(page);
  await expect(panel.getByRole("button", { name: "Edit", exact: true })).toBeFocused();
  await expect(binderExportAction(page)).toBeVisible();
  await expect(trigger).toHaveAttribute("aria-expanded", "true");
  await page.waitForTimeout(150);
  expect(requests, "opening the binder menu performs no export read").toEqual([]);

  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
  await expect(trigger).toBeFocused();
  expect(requests).toEqual([]);

  await openBinderMenu(page);
  await page.mouse.click(2, 2);
  await expect(page.locator(".binder-box-menu__panel")).toHaveCount(0);
  expect(requests, "closing the menu never starts a download").toEqual([]);
});
test("image caching stays pinned to the collection selected when the real job starts", async ({ page }) => {
  test.setTimeout(90_000);
  const authored = await fixture(page);
  await ensureAuthoredPair(page, authored);
  const headers = await writeHeaders(page.request);
  const held = await page.request.post("/test-control/images/hold", { headers, data: {} });
  expect(held.status(), await held.text()).toBe(200);
  try {
    await page.goto("/#cards");
    const popover = await openMaintenanceTool(page, "Offline pictures");
    const section = popover.locator(".data-safety");
    const picker = section.getByRole("combobox", { name: "Which binder?" });
    await section.getByRole("button", { name: "Load binders" }).click();
    await expect(picker).toBeEnabled();
    await picker.selectOption(authored.ids.alpha);

    let startBody: unknown;
    page.on("request", (request) => {
      if (request.method() === "POST" && new URL(request.url()).pathname === "/api/media/hydrate/collection") {
        startBody = request.postDataJSON();
      }
    });
    const mediaStatus = await page.request.get("/api/media/status");
    expect(mediaStatus.ok()).toBeTruthy();
    expect(await mediaStatus.json()).toMatchObject({ cache: { configured: true } });
    await expect(section.getByRole("button", { name: "Save pictures" })).toBeEnabled();
    await section.getByRole("button", { name: "Save pictures" }).click();
    await expect
      .poll(async () => {
        const response = await page.request.get("/test-control/images/status");
        return (await response.json()).pending;
      })
      .toBeGreaterThan(0);

    expect(startBody).toEqual({ collectionId: authored.ids.alpha });
    await expect(section.getByRole("status").filter({ hasText: "Saving pictures of: Alpha" })).toBeVisible();
    await picker.selectOption(authored.ids.bravo);
    await expect(picker).toHaveValue(authored.ids.bravo);
    await expect(section.getByRole("status").filter({ hasText: "Saving pictures of: Alpha" })).toBeVisible();
    const runningResponse = await page.request.get("/api/media/status");
    expect(runningResponse.ok()).toBeTruthy();
    expect(await runningResponse.json()).toMatchObject({
      hydrate: { state: "running", target: { collectionId: authored.ids.alpha, displayName: "Alpha" } },
    });
  } finally {
    const released = await page.request.post("/test-control/images/release", { headers, data: {} });
    expect(released.ok(), await released.text()).toBeTruthy();
  }

  await expect
    .poll(
      async () => {
        const response = await page.request.get("/api/media/status");
        expect(response.ok()).toBeTruthy();
        const status = await response.json();
        return status.hydrate.state;
      },
      { timeout: 30_000 },
    )
    .toMatch(/succeeded|failed|cancelled/);
  const terminalResponse = await page.request.get("/api/media/status");
  expect(await terminalResponse.json()).toMatchObject({
    hydrate: { target: { collectionId: authored.ids.alpha, displayName: "Alpha" } },
  });
});

test("maintenance image caching fails closed for malformed or stale selected targets", async ({ page }) => {
  const authored = await fixture(page);
  await ensureAuthoredPair(page, authored);
  await page.goto("/#cards");
  const popover = await openMaintenanceTool(page, "Offline pictures");
  const section = popover.locator(".data-safety");
  const imageCard = section.locator('.settings-panel[data-settings-panel="collection-images"]');
  const picker = imageCard.getByRole("combobox", { name: "Which binder?" });
  const cacheImages = section.getByRole("button", { name: "Save pictures" });
  await expect(section.getByRole("heading", { name: "Collection export", exact: true })).toHaveCount(0);
  await expect(section.getByRole("button", { name: /Export collection|Export CSV|Download CSV/ })).toHaveCount(0);
  await expect(page.getByRole("dialog", { name: "Export collection", exact: true })).toHaveCount(0);
  await expect(section.locator(".collection-export-action")).toHaveCount(0);
  await section.getByRole("button", { name: "Load binders" }).click();
  await expect(picker).toBeEnabled();
  await picker.selectOption(authored.ids.alpha);
  await expect(cacheImages).toBeEnabled();

  let responseMode: "malformed" | "missing" = "malformed";
  await page.route("**/api/collection/named/collections", async (route) => {
    if (responseMode === "malformed") {
      return route.fulfill({
        json: { state: "available", collections: [{ displayName: "missing required identity" }] },
      });
    }
    const response = await route.fetch();
    const overview = await response.json();
    overview.collections = overview.collections.filter(
      (entry: { collectionId: string }) => entry.collectionId !== authored.ids.alpha,
    );
    return route.fulfill({ response, json: overview });
  });

  await section.getByRole("button", { name: "Refresh binders" }).click();
  await expect(section.getByRole("alert")).toBeVisible();
  await expect(picker).toBeDisabled();
  await expect(cacheImages).toBeDisabled();

  responseMode = "missing";
  await section.getByRole("button", { name: "Refresh binders" }).click();
  await expect(section.getByText("This binder is no longer available. Choose another one.")).toBeVisible();
  await expect(picker).toHaveValue("");
  await expect(cacheImages).toBeDisabled();
});
test("overview first-panel Import writes only on explicit action for new and existing imported destinations", async ({
  page,
}, testInfo) => {
  test.setTimeout(90_000);
  const authored = await fixture(page);
  await ensureAuthoredPair(page, authored);
  let previewRequests = 0;
  let applyRequests = 0;
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (request.method() === "POST" && path === "/api/collection/named/import/preview") previewRequests += 1;
    if (request.method() === "POST" && path === "/api/collection/named/import/apply") applyRequests += 1;
  });

  await page.goto("/#collection");
  const panel = await revealCollectionImport(page);
  await expect(panel.getByRole("heading", { name: "Import", exact: true })).toBeVisible();
  const newName = `Panel ${testInfo.project.name} ${Date.now()}`;
  await uploadOverviewCsv(page, "new-clean.csv", authored.csvEnglish);
  await chooseNewName(page, newName);
  await page.waitForTimeout(150);
  // Choosing a local file only stages text. No preview and no inventory write.
  expect(previewRequests).toBe(0);
  expect(applyRequests).toBe(0);
  await expect(collectionCreateBinderButton(page)).toBeEnabled();
  await expect(panel.getByRole("button", { name: /^(?:Apply|Review)$/ })).toHaveCount(0);

  const newResponsePromise = waitForImportResponse(page);
  await startCollectionImport(page);
  const newResponse = await newResponsePromise;
  expect(newResponse.ok(), await newResponse.text()).toBeTruthy();
  expect((await newResponse.json()).state).toBe("applied");
  await expectCollectionImportSucceeded(page, `now active in ${newName}.`);
  await expect(page).toHaveURL(/#collection$/);
  await expect(collectionsRegion(page).getByRole("heading", { name: newName, exact: true })).toBeVisible();
  const maintenance = await openMaintenanceTool(page, "Offline pictures");
  await maintenance.getByRole("button", { name: "Load binders" }).click();
  await expect(
    maintenance.getByRole("combobox", { name: "Which binder?" }).locator("option", { hasText: newName }),
  ).toHaveCount(1);
  await closeMaintenance(page);

  const uniqueCsv = `scryfall_id,quantity,finish\n${authored.printingId},4,foil\n`;
  await uploadOverviewCsv(page, "alpha-existing.csv", uniqueCsv);
  // The next import starts by reopening the disclosure and clearing the prior
  // success outcome; it never addresses controls inside the hidden panel.
  await expectCollectionImportStillOpen(page);
  await chooseImportedDestination(page, authored.ids.alpha, "Alpha");
  const existingResponsePromise = waitForImportResponse(page);
  await startCollectionImport(page);
  const existingResponse = await existingResponsePromise;
  expect(existingResponse.ok(), await existingResponse.text()).toBeTruthy();
  expect((await existingResponse.json()).state).toBe("applied");
  await expectCollectionImportSucceeded(page, "now active in Alpha.");
  const alphaAfter = await (
    await page.request.get(`/api/collection/named/collections/${authored.ids.alpha}?limit=60`)
  ).json();
  // Importing adds the file's four copies to Alpha's existing five.
  expect(alphaAfter.totalQuantity).toBe(9);

  // The identical file and destination add another four copies.
  await uploadOverviewCsv(page, "alpha-existing.csv", uniqueCsv);
  await expectCollectionImportStillOpen(page);
  await chooseImportedDestination(page, authored.ids.alpha, "Alpha");
  const repeatedResponsePromise = waitForImportResponse(page);
  await startCollectionImport(page);
  const repeatedResponse = await repeatedResponsePromise;
  expect(repeatedResponse.ok(), await repeatedResponse.text()).toBeTruthy();
  expect((await repeatedResponse.json()).state).toBe("applied");
  await expectCollectionImportSucceeded(page, "now active in Alpha.");
  const alphaRepeated = await (
    await page.request.get(`/api/collection/named/collections/${authored.ids.alpha}?limit=60`)
  ).json();
  expect(alphaRepeated.totalQuantity).toBe(13);
});

test("the same CSV imports into two binders in one click each with no duplicate-holdings warning", async ({
  page,
}, testInfo) => {
  test.setTimeout(120_000);
  const authored = await fixture(page);
  let previewRequests = 0;
  let applyRequests = 0;
  page.on("request", (request) => {
    if (request.method() !== "POST") return;
    const path = new URL(request.url()).pathname;
    if (path === "/api/collection/named/import/preview") previewRequests += 1;
    if (path === "/api/collection/named/import/apply") applyRequests += 1;
  });

  await page.goto("/#collection");
  const names = [
    `Same CSV A ${testInfo.project.name} ${Date.now()}`,
    `Same CSV B ${testInfo.project.name} ${Date.now()}`,
  ];
  const applied: Array<{ collectionId: string; lotId: string }> = [];
  for (const name of names) {
    await uploadOverviewCsv(page, "same-csv.csv", authored.csvEnglish);
    await chooseNewName(page, name);
    await expect(page.locator(".warning-check")).toHaveCount(0);
    const response = await submitStagedImport(page);
    expect(response.ok(), await response.text()).toBeTruthy();
    const body = await response.json();
    expect(body.state).toBe("applied");
    expect(body.quantity).toBe(3);
    await expectCollectionImportSucceeded(page, `now active in ${name}.`);
    const detail = await (
      await page.request.get(`/api/collection/named/collections/${body.collectionId}?limit=60`)
    ).json();
    expect(detail.totalQuantity).toBe(3);
    expect(detail.items).toHaveLength(1);
    applied.push({ collectionId: body.collectionId, lotId: detail.items[0].lotId });
  }
  expect(new Set(applied.map((entry) => entry.collectionId)).size).toBe(2);
  expect(applied[0]!.lotId).not.toBe(applied[1]!.lotId);
  expect(previewRequests, "each Import checks the file once").toBe(2);
  expect(applyRequests, "each Import applies once; no review loop").toBe(2);
});

test("destination search filters by name, states no match, retains the selected UUID, and focuses the new name", async ({
  page,
}) => {
  const authored = await fixture(page);
  await ensureAuthoredPair(page, authored);
  await page.goto("/#collection");
  const panel = await revealCollectionImport(page);
  await uploadOverviewCsv(page, "chooser-search.csv", authored.csvEnglish);
  await expect(panel.getByRole("heading", { name: "Choose a binder", exact: true })).toBeVisible();
  await expect(collectionImportButton(page)).toHaveCount(0);

  const search = collectionDestinationSearch(page);
  await search.fill("Alpha");
  await expect(collectionDestinationCard(page, authored.ids.alpha)).toBeVisible();
  await expect(collectionDestinationCard(page, authored.ids.bravo)).toHaveCount(0);

  await search.fill("definitely-no-binder");
  await expect(panel.getByText("No binder matches that search.", { exact: true })).toBeVisible();
  await expect(panel.locator(".binder-picker-card")).toHaveCount(0);

  await search.fill("");
  await expect(collectionDestinationCard(page, authored.ids.bravo)).toBeVisible();
  const newInput = await chooseNewCollectionDestination(page);
  await expect(newInput).toBeFocused();
  await expect(collectionNewCollectionTrigger(page)).toHaveAttribute("aria-expanded", "true");
  await newInput.fill("Search focus binder");
  await expect(collectionCreateBinderButton(page)).toBeEnabled();

  // Cancel closes only the stacked dialog and returns to the chooser; nothing
  // is selected or written.
  await collectionNewBinderDialog(page).getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(collectionNewBinderDialog(page)).toHaveCount(0);
  await expect(panel.getByRole("heading", { name: "Choose a binder", exact: true })).toBeVisible();
  await expect(collectionDestinationCard(page, authored.ids.alpha)).toBeVisible();
  await expect(collectionNewCollectionTrigger(page)).toBeFocused();
});

test("New binder stacks the create dialog, returns to the chooser on Escape/click-out and imports the created binder at once", async ({
  page,
}, testInfo) => {
  test.setTimeout(90_000);
  const authored = await fixture(page);
  await page.goto("/#collection");
  const panel = await revealCollectionImport(page);
  await uploadOverviewCsv(page, "stacked-create.csv", authored.csvEnglish);

  const trigger = collectionNewCollectionTrigger(page);
  await trigger.click();
  const stacked = collectionNewBinderDialog(page);
  await expect(stacked).toBeVisible();
  await expect(stacked.getByLabel("Name")).toBeFocused();
  await expect(stacked.getByRole("button", { name: /^Color:/ })).toBeVisible();
  await expect(stacked.getByRole("button", { name: "Image", exact: true })).toBeVisible();

  // Escape closes only the stacked dialog and returns focus to the chooser's +.
  await page.keyboard.press("Escape");
  await expect(stacked).toHaveCount(0);
  await expect(panel.getByRole("heading", { name: "Choose a binder", exact: true })).toBeVisible();
  await expect(trigger).toBeFocused();

  // A click outside the stacked dialog is the same return, not a flow end.
  await trigger.click();
  await expect(stacked).toBeVisible();
  await page.mouse.click(2, 2);
  await expect(stacked).toHaveCount(0);
  await expect(panel.getByRole("heading", { name: "Choose a binder", exact: true })).toBeVisible();
  await expect(trigger).toBeFocused();

  const name = `Stacked ${testInfo.project.name} ${Date.now()}`;
  await trigger.click();
  await collectionNewNameInput(page).fill(name);
  await stacked.getByRole("button", { name: /^Color:/ }).click();
  await stacked.getByRole("dialog", { name: "Color" }).getByRole("button", { name: "Green", exact: true }).click();
  await expect(collectionCreateBinderButton(page)).toBeEnabled();
  const applyResponse = waitForImportResponse(page);
  await startCollectionImport(page);
  const applied = await applyResponse;
  expect(applied.ok(), await applied.text()).toBeTruthy();
  expect((await applied.json()).state).toBe("applied");
  await expect(stacked).toHaveCount(0);
  await expectCollectionImportSucceeded(page, `now active in ${name}.`);
  const tile = collectionsRegion(page).getByRole("link", { name, exact: true });
  await expect(tile).toBeVisible();
  await expect(tile).toContainText("3 Cards");
  // The chosen colour was stored on the binder the import created.
  await expect(tile).toHaveCSS("border-left-color", "rgb(76, 175, 80)");
});

test("an invalid file is refused at OK with its reason and opens no chooser", async ({ page }) => {
  await fixture(page);
  let applyRequests = 0;
  page.on("request", (request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname === "/api/collection/named/import/apply")
      applyRequests += 1;
  });
  await page.goto("/#collection");
  const panel = await revealCollectionImport(page);
  await panel.getByLabel("From file", { exact: true }).setInputFiles({
    name: "invalid.csv",
    mimeType: "text/csv",
    buffer: Buffer.from("quantity,name\n"),
  });
  await expect(panel.locator(".collection-import-source-summary")).toContainText("invalid.csv");

  const validation = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" && new URL(response.url()).pathname === "/api/collection/import/validate",
  );
  await collectionContinueButton(page).click();
  expect((await validation).status()).toBe(200);
  await expect(panel.getByRole("alert")).toContainText(/Nothing has been imported.*no collection rows/i);
  await expect(panel.getByRole("heading", { name: "Import", exact: true })).toBeVisible();
  await expect(panel.getByRole("heading", { name: "Choose a binder", exact: true })).toHaveCount(0);
  expect(applyRequests, "validation never imports").toBe(0);
});

test("importing into an existing binder twice adds both files to its cards", async ({ page }, testInfo) => {
  const authored = await fixture(page);
  const name = `Additive ${testInfo.project.name} ${Date.now()}`;
  const collectionId = await applyAuthoredNewCsv(
    page.request,
    name,
    `scryfall_id,quantity,finish\n${authored.printingId},1,foil\n`,
  );
  await page.goto("/#collection");

  await uploadOverviewCsv(page, "first.csv", authored.csvTwo);
  await chooseImportedDestination(page, collectionId, name);
  const first = await submitStagedImport(page);
  expect(first.ok(), await first.text()).toBeTruthy();
  expect((await first.json()).state).toBe("applied");
  await expectCollectionImportSucceeded(page, `now active in ${name}.`);

  await uploadOverviewCsv(page, "second.csv", authored.csvFive);
  await chooseImportedDestination(page, collectionId, name);
  const second = await submitStagedImport(page);
  expect(second.ok(), await second.text()).toBeTruthy();
  expect((await second.json()).state).toBe("applied");
  await expectCollectionImportSucceeded(page, `now active in ${name}.`);

  const detail = await (await page.request.get(`/api/collection/named/collections/${collectionId}?limit=60`)).json();
  // The two files add to the binder rather than replacing its contents.
  expect(detail.totalQuantity).toBe(8);
  expect(detail.items).toHaveLength(3);
  expect(detail.items.map((item: { quantity: number }) => item.quantity).sort()).toEqual([1, 2, 5]);
});

test("invalid CSV shows an inline error without applying; a warning CSV imports in one click", async ({
  page,
}, testInfo) => {
  test.setTimeout(90_000);
  const authored = await fixture(page);
  await ensureAuthoredPair(page, authored);
  let applyRequests = 0;
  page.on("request", (request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname === "/api/collection/named/import/apply")
      applyRequests += 1;
  });
  await page.goto("/#collection");
  const panel = await revealCollectionImport(page);
  // A real unresolved correction row from the authored fixture is invalid input:
  // OK refuses it in place, renders no review, and never reaches a destination.
  await collectionCsvFileInput(page).setInputFiles({
    name: "correction-needed.csv",
    mimeType: "text/csv",
    buffer: Buffer.from(authored.csvCorrection),
  });
  await expect(panel.locator(".collection-import-source-summary")).toContainText("correction-needed.csv");
  const validation = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" && new URL(response.url()).pathname === "/api/collection/import/validate",
  );
  await collectionContinueButton(page).click();
  expect((await validation).status()).toBe(200);
  await expect(panel.getByRole("alert")).toContainText(/Nothing has been imported/i);
  await expect(panel.locator(".review-panel, .import-preview, .warning-check")).toHaveCount(0);
  await expect(panel.getByRole("heading", { name: "Import", exact: true })).toBeVisible();
  await expect(panel.getByRole("heading", { name: "Choose a binder", exact: true })).toHaveCount(0);
  expect(applyRequests).toBe(0);

  // A warning-only CSV (one unknown preserved column) has nothing to confirm:
  // the same click runs the guarded apply and closes the panel.
  const warningCsv = authored.csvTwo
    .replace("finish\n", "finish,custom_note\n")
    .replace(",foil\n", ",foil,preserved\n");
  await uploadOverviewCsv(page, "warning-review.csv", warningCsv);
  await chooseImportedDestination(page, authored.ids.alpha, "Alpha");
  await expect(panel.locator(".warning-check")).toHaveCount(0);
  const warningResponse = await submitStagedImport(page);
  expect(warningResponse.ok(), await warningResponse.text()).toBeTruthy();
  expect((await warningResponse.json()).state).toBe("applied");
  expect(applyRequests).toBe(1);
  await expectCollectionImportSucceeded(page, "now active in Alpha.");
  const result = page.locator(".collection-import-result");
  await expect(result).toBeVisible();
  await expect(result.getByRole("status")).toContainText("1 warning from this import.");
  const warningSummary = result.locator("summary");
  await expect(warningSummary).toHaveText("Show 1 warning");
  await warningSummary.click();
  await expect(result.locator("li")).toContainText(/Unknown column/i);
  await result.getByRole("button", { name: "Dismiss import warnings", exact: true }).click();
  await expect(result).toHaveCount(0);

  // A new-destination collision is reported in this panel, retaining filename and
  // the chosen name for correction. It never opens a second import screen.
  const collisionCsv = `scryfall_id,quantity,finish\n${authored.printingId},7,foil\n`;
  await uploadOverviewCsv(page, "collision.csv", collisionCsv);
  await chooseNewName(page, "Alpha");
  const collisionPreview = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname === "/api/collection/named/import/preview",
  );
  await startCollectionImport(page);
  expect((await collisionPreview).status()).toBe(409);
  await expect(panel.getByRole("alert")).toContainText(
    /already exists|already uses that name|name.*(taken|collision)/i,
  );
  await expectCollectionImportStillOpen(page);
  await expect(panel.getByText(/Source: collision\.csv/)).toBeVisible();
  await expect(collectionNewBinderDialog(page)).toHaveCount(0);
  await expect(page.locator(".collection-page:not(.collection-overview):visible")).toHaveCount(0);

  // The create dialog closed with the failed import, so retrying starts there again.
  const retryName = `Retry ${testInfo.project.name} ${Date.now()}`;
  await chooseNewName(page, retryName);
  const retryResponse = await submitStagedImport(page);
  expect(retryResponse.ok(), await retryResponse.text()).toBeTruthy();
  expect((await retryResponse.json()).state).toBe("applied");
  await expectCollectionImportSucceeded(page, `now active in ${retryName}.`);
});

test("overview Import refuses a stale head without retrying, then applies only on explicit Import", async ({
  page,
}, testInfo) => {
  test.setTimeout(90_000);
  const authored = await fixture(page);
  await ensureAuthoredPair(page, authored);
  let applyRequests = 0;
  page.on("request", (request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname === "/api/collection/named/import/apply")
      applyRequests += 1;
  });
  await page.goto("/#collection");
  const panel = await revealCollectionImport(page);
  const staleCsv = `scryfall_id,quantity,finish\n${authored.printingId},6,foil\n`;
  await uploadOverviewCsv(page, "alpha-stale.csv", staleCsv);
  await chooseImportedDestination(page, authored.ids.alpha, "Alpha");
  let releasePreview: (() => void) | undefined;
  let previewStarted: (() => void) | undefined;
  const previewFetched = new Promise<void>((resolve) => (previewStarted = resolve));
  await page.route(
    "**/api/collection/named/import/preview",
    async (route) => {
      const response = await route.fetch();
      previewStarted?.();
      await new Promise<void>((resolve) => (releasePreview = resolve));
      await route.fulfill({ response });
    },
    { times: 1 },
  );
  const staleApplyPromise = waitForImportResponse(page);
  await startCollectionImport(page);
  await previewFetched;
  await applyAuthoredCsv(page.request, authored.ids.alpha, authored.csvTwo);
  releasePreview?.();
  const staleApply = await staleApplyPromise;
  expect(staleApply.status()).toBe(409);
  await expect(panel.getByRole("alert")).toContainText(/changed|stale|Import/i);
  await expectCollectionImportStillOpen(page);
  await expect(panel.getByText(/Source: alpha-stale\.csv/)).toBeVisible();
  expect(applyRequests).toBe(1);

  await chooseImportedDestination(page, authored.ids.alpha, "Alpha");
  const retryApplyPromise = waitForImportResponse(page);
  await startCollectionImport(page);
  const retryApply = await retryApplyPromise;
  expect(retryApply.ok(), await retryApply.text()).toBeTruthy();
  expect((await retryApply.json()).state).toBe("applied");
  await expectCollectionImportSucceeded(page, "now active in Alpha.");
});

test("hidden preview and committed publication do not steal the route and invalidate overview state", async ({
  page,
}, testInfo) => {
  test.setTimeout(90_000);
  const authored = await fixture(page);
  await ensureAuthoredPair(page, authored);
  let applyRequests = 0;
  page.on("request", (request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname === "/api/collection/named/import/apply")
      applyRequests += 1;
  });
  await page.goto("/#collection");
  const panel = await revealCollectionImport(page);
  const name = `Hidden ${testInfo.project.name} ${Date.now()}`;
  await uploadOverviewCsv(page, "hidden-preview.csv", `scryfall_id,quantity,finish\n${authored.printingId},9,foil\n`);
  await chooseNewName(page, name);
  let releasePreview: (() => void) | undefined;
  let previewStarted: (() => void) | undefined;
  const previewFetched = new Promise<void>((resolve) => (previewStarted = resolve));
  await page.route(
    "**/api/collection/named/import/preview",
    async (route) => {
      const response = await route.fetch();
      previewStarted?.();
      await new Promise<void>((resolve) => (releasePreview = resolve));
      await route.fulfill({ response }).catch(() => undefined);
    },
    { times: 1 },
  );
  await startCollectionImport(page);
  await previewFetched;
  const abortedPreview = page.waitForEvent(
    "requestfailed",
    (request) =>
      request.method() === "POST" && new URL(request.url()).pathname === "/api/collection/named/import/preview",
  );
  // The overlay is modal, so navigate by hash as a back/forward would.
  await page.evaluate(() => {
    location.hash = "#cards";
  });
  await expect(page).toHaveURL(/#cards$/);
  await abortedPreview;
  releasePreview?.();
  expect(applyRequests).toBe(0);
  await page.evaluate(() => {
    location.hash = "#collection";
  });
  await expect(collectionOptionsTrigger(page)).toHaveAttribute("aria-expanded", "false");
  await expect(panel).toBeHidden();
  await revealCollectionImport(page);
  await expect(panel).toBeVisible();
  await expect(panel.getByText(/Source: hidden-preview\.csv/)).toBeVisible();
  await expect(page).toHaveURL(/#collection$/);

  // Start a real publication and let the server commit before the panel is
  // hidden. The duplicate lock must not allow a second overlapping publication.
  let releaseApply: (() => void) | undefined;
  let applyCommitted: (() => void) | undefined;
  const committed = new Promise<void>((resolve) => (applyCommitted = resolve));
  await page.route(
    "**/api/collection/named/import/apply",
    async (route) => {
      const response = await route.fetch();
      applyCommitted?.();
      await new Promise<void>((resolve) => (releaseApply = resolve));
      await route.fulfill({ response }).catch(() => undefined);
    },
    { times: 1 },
  );
  // The hidden preview aborted before any binder existed; a fresh explicit
  // Create is the only way to publish, and the progress surface owns it.
  await chooseNewName(page, name);
  await startCollectionImport(page);
  await committed;
  expect(applyRequests, "one explicit publication only").toBe(1);
  // The overlay is modal, so navigate by hash as a back/forward would.
  await page.evaluate(() => {
    location.hash = "#cards";
  });
  await expect(page).toHaveURL(/#cards$/);
  // The URL can change before React hides the overview. Observe deactivation
  // before releasing the receipt so the refresh belongs to the next visit.
  await expect(panel).toHaveCount(0);
  const presentationSaved = waitForImportedBinderPresentation(page, name);
  releaseApply?.();
  await presentationSaved;
  await expect(page.locator(".collection-import-pending")).toHaveCount(0);
  await expect(page).toHaveURL(/#cards$/);
  // The overview rereads only once the settled apply bumps its signal; under load that read can
  // outlast the heading's 5 s budget, so wait for it first (#658).
  const overviewRead = page.waitForResponse(
    (response) =>
      response.request().method() === "GET" && new URL(response.url()).pathname === "/api/collection/named/collections",
    { timeout: 30_000 },
  );
  await page.evaluate(() => {
    location.hash = "#collection";
  });
  await overviewRead;
  await expect(collectionsRegion(page).getByRole("heading", { name, exact: true })).toBeVisible();
});
test("uncertain and misdirected receipts refresh committed state while retaining the draft", async ({
  page,
}, testInfo) => {
  test.setTimeout(90_000);
  const authored = await fixture(page);
  await ensureAuthoredPair(page, authored);
  let applyRequests = 0;
  page.on("request", (request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname === "/api/collection/named/import/apply")
      applyRequests += 1;
  });
  await page.goto("/#collection");
  const panel = await revealCollectionImport(page);
  await uploadOverviewCsv(
    page,
    "uncertain-receipt.csv",
    `scryfall_id,quantity,finish\n${authored.printingId},8,foil\n`,
  );
  await chooseImportedDestination(page, authored.ids.alpha, "Alpha");
  await page.route(
    "**/api/collection/named/import/apply",
    async (route) => {
      const response = await route.fetch();
      const body = await response.json();
      delete body.state;
      await route.fulfill({ response, json: body });
    },
    { times: 1 },
  );
  await startCollectionImport(page);
  await expect(panel.getByRole("alert")).toContainText(/did not confirm|check the collection/i);
  await expectCollectionImportStillOpen(page);
  const committed = await (
    await page.request.get(`/api/collection/named/collections/${authored.ids.alpha}?limit=1`)
  ).json();
  expect(committed.totalQuantity).toBe(13);
  await expect(collectionsRegion(page).getByRole("link", { name: "Alpha", exact: true })).toContainText("13 Cards");
  await expect(panel.getByText(/Source: uncertain-receipt\.csv/)).toBeVisible();
  expect(applyRequests).toBe(1);
  await page.waitForTimeout(250);
  expect(applyRequests, "no automatic retry after an uncertain receipt").toBe(1);

  // A differently named collection in a successful write receipt is rejected as
  // misdirected, but the committed Alpha update still refreshes the overview.
  await uploadOverviewCsv(
    page,
    "misdirected-receipt.csv",
    `scryfall_id,quantity,finish\n${authored.printingId},10,foil\n`,
  );
  await chooseImportedDestination(page, authored.ids.alpha, "Alpha");
  await page.route(
    "**/api/collection/named/import/apply",
    async (route) => {
      const response = await route.fetch();
      const body = await response.json();
      body.collectionId = authored.ids.bravo;
      await route.fulfill({ response, json: body });
    },
    { times: 1 },
  );
  await startCollectionImport(page);
  await expect(panel.getByRole("alert")).toContainText(/different collection|check the collection/i);
  await expectCollectionImportStillOpen(page);
  const misdirectedCommit = await (
    await page.request.get(`/api/collection/named/collections/${authored.ids.alpha}?limit=1`)
  ).json();
  expect(misdirectedCommit.totalQuantity).toBe(23);
  await expect(collectionsRegion(page).getByRole("link", { name: "Alpha", exact: true })).toContainText("23 Cards");
  await expect(panel.getByText(/Source: misdirected-receipt\.csv/)).toBeVisible();
  expect(applyRequests).toBe(2);
});
test("renaming imported and manual collections preserves inventory identity and snapshot state", async ({ page }) => {
  const authored = await fixture(page);
  await ensureAuthoredPair(page, authored);
  const beforeResponse = await page.request.get(`/api/collection/named/collections/${authored.ids.alpha}?limit=60`);
  const before = await beforeResponse.json();
  expect(before.totalQuantity).toBe(5);
  expect(before.items).toHaveLength(1);

  await page.goto(`/#collection/named/${authored.ids.alpha}`);
  await expect(detailTitle(page)).toHaveText("Alpha");
  // The removed Collection copies trigger must stay gone on a ready named collection.
  await expect(page.getByRole("button", { name: "Browse current copies", exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "Rename", exact: true }).click();
  const rename = page.locator(".collection-rename-form");
  const nameInput = rename.getByLabel("Collection name");
  await expect(nameInput).toHaveValue("Alpha");

  await nameInput.fill("   ");
  await rename.getByRole("button", { name: "Save" }).click();
  await expect(page.locator(".collection-rename-error")).toContainText(/enter a name/i);
  await expect(nameInput).toBeEnabled();

  await nameInput.fill("Discarded draft");
  await page.keyboard.press("Escape");
  await expect(rename).toHaveCount(0);
  await expect(detailTitle(page)).toHaveText("Alpha");

  await page.getByRole("button", { name: "Rename", exact: true }).click();
  const staleRename = page.locator(".collection-rename-form");
  await staleRename.getByLabel("Collection name").fill("Browser Alpha");
  await setCollectionName(page.request, authored.ids.alpha, "Changed elsewhere");
  await staleRename.getByRole("button", { name: "Save" }).click();
  await expect(staleRename).toBeVisible();
  await expect(staleRename.getByLabel("Collection name")).toHaveValue("Browser Alpha");
  await expect(staleRename).toContainText(/changed|renamed|stale|reload/i);
  await staleRename.getByRole("button", { name: "Cancel" }).click();
  await expect(staleRename).toHaveCount(0);

  await page.getByRole("button", { name: "Rename", exact: true }).click();
  const retryRename = page.locator(".collection-rename-form");
  await expect(retryRename.getByLabel("Collection name")).toHaveValue("Changed elsewhere");
  await retryRename.getByLabel("Collection name").fill("Renamed Alpha");
  await page.keyboard.press("Enter");
  await expect(retryRename).toHaveCount(0);
  await expect(detailTitle(page)).toHaveText("Renamed Alpha");

  const afterResponse = await page.request.get(`/api/collection/named/collections/${authored.ids.alpha}?limit=60`);
  const after = await afterResponse.json();
  expect(after.collectionId).toBe(before.collectionId);
  expect(after.displayName).toBe("Renamed Alpha");
  expect(after.activeSnapshotId).toBe(before.activeSnapshotId);
  expect(after.totalLots).toBe(before.totalLots);
  expect(after.totalQuantity).toBe(before.totalQuantity);
  expect(after.items.map((item: { lotId: string; quantity: number }) => [item.lotId, item.quantity])).toEqual(
    before.items.map((item: { lotId: string; quantity: number }) => [item.lotId, item.quantity]),
  );

  await page.reload();
  await expect(detailTitle(page)).toHaveText("Renamed Alpha");
  await expect(page.locator(".collection-heading-summary, .collection-metrics--current")).toHaveCount(0);
  await page.getByRole("button", { name: /Back to collections/ }).click();
  const overviewEntry = page.locator(".collection-overview-entry").filter({ hasText: "Renamed Alpha" });
  await expect(overviewEntry.locator(".collection-overview-summary")).toContainText("5 Cards");
  await expect(overviewEntry.getByLabel("Current collection value")).toContainText("$");
  await expect(overviewEntry).toHaveAttribute("title", /5 owned cards.*original source/i);
  await expect(overviewEntry).not.toContainText(/Inventory rows|Price/i);
  await expect(overviewEntry.getByRole("heading", { name: "Renamed Alpha", exact: true })).toBeVisible();

  await page.goto(`/#collection/named/${authored.ids.bravo}`);
  await page.getByRole("button", { name: "Rename", exact: true }).click();
  const delayedRename = page.locator(".collection-rename-form");
  await delayedRename.getByLabel("Collection name").fill("Slow Bravo");
  let releaseRename: (() => void) | undefined;
  let renameRequestStarted: (() => void) | undefined;
  const renameStarted = new Promise<void>((resolve) => (renameRequestStarted = resolve));
  await page.route(`**/api/collection/named/collections/${authored.ids.bravo}`, async (route) => {
    if (route.request().method() !== "PATCH") return route.continue();
    const response = await route.fetch();
    renameRequestStarted?.();
    await new Promise<void>((resolve) => (releaseRename = resolve));
    await route.fulfill({ response }).catch(() => undefined);
  });
  const delayedResponse = page.waitForResponse(
    (response) =>
      response.request().method() === "PATCH" &&
      new URL(response.url()).pathname === `/api/collection/named/collections/${authored.ids.bravo}`,
  );
  await delayedRename.getByRole("button", { name: "Save" }).click();
  await renameStarted;
  await expect(delayedRename.getByLabel("Collection name")).toBeDisabled();
  await expect(delayedRename.getByRole("button", { name: "Saving…" })).toBeDisabled();
  await page.getByRole("button", { name: /Back to collections/ }).click();
  await page.getByRole("link", { name: "Renamed Alpha", exact: true }).click();
  await expect(detailTitle(page)).toHaveText("Renamed Alpha");
  const alphaCardNameSearch = page
    .locator(".collection-page:not(.collection-overview):visible")
    .getByLabel("Card name", { exact: true });
  await alphaCardNameSearch.focus();
  await expect(alphaCardNameSearch).toBeFocused();
  releaseRename?.();
  await delayedResponse;
  await expect(page).toHaveURL(new RegExp(authored.ids.alpha));
  await expect(detailTitle(page)).toHaveText("Renamed Alpha");
  await expect(alphaCardNameSearch).toBeFocused();

  const manualBeforeResponse = await page.request.get(
    `/api/collection/named/collections/${authored.ids.manual}?limit=1`,
  );
  const manualBefore = await manualBeforeResponse.json();
  await page.goto(`/#collection/named/${authored.ids.manual}`);
  await expect(detailTitle(page)).toHaveText("Manual");
  expect(manualBefore.kind).toBe("manual");
  await page.getByRole("button", { name: "Rename", exact: true }).click();
  const manualRename = page.locator(".collection-rename-form");
  await expect(manualRename.getByLabel("Collection name")).toHaveValue("Manual");
  await manualRename.getByLabel("Collection name").fill("Manual Binder");
  await manualRename.getByRole("button", { name: "Save" }).click();
  await expect(manualRename).toHaveCount(0);
  await expect(detailTitle(page)).toHaveText("Manual Binder");
  await expect(page.getByRole("radio", { name: /Manual Binder/ })).toHaveCount(0);
  const manualAfterResponse = await page.request.get(
    `/api/collection/named/collections/${authored.ids.manual}?limit=1`,
  );
  const manualAfter = await manualAfterResponse.json();
  expect(manualAfter.collectionId).toBe(manualBefore.collectionId);
  expect(manualAfter.displayName).toBe("Manual Binder");
  expect(manualAfter.activeSnapshotId).toBe(manualBefore.activeSnapshotId);
  expect(manualAfter.totalQuantity).toBe(manualBefore.totalQuantity);
});

test("overview import is dismissed by Escape across a rename and imports only a fresh draft once", async ({ page }) => {
  test.setTimeout(90_000);
  const authored = await fixture(page);
  await ensureAuthoredPair(page, authored);
  let applyRequests = 0;
  page.on("request", (request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname === "/api/collection/named/import/apply")
      applyRequests += 1;
  });
  await page.goto("/#collection");
  const panel = await revealCollectionImport(page);
  await uploadOverviewCsv(page, "rename-draft.csv", authored.csvEnglish);
  await chooseImportedDestination(page, authored.ids.alpha, "Alpha");
  expect(applyRequests).toBe(0);
  const before = await (
    await page.request.get(`/api/collection/named/collections/${authored.ids.alpha}?limit=1`)
  ).json();

  // The overlay is modal: Escape ends the flow, then the page is usable.
  await hideCollectionImport(page);
  await collectionsRegion(page).getByRole("link", { name: "Alpha", exact: true }).click();
  await expect(detailTitle(page)).toHaveText("Alpha");
  await page.getByRole("button", { name: "Rename", exact: true }).click();
  const form = page.locator(".collection-rename-form");
  await form.getByLabel("Collection name").fill("Alpha draft rename");
  await form.getByRole("button", { name: "Save" }).click();
  await expect(detailTitle(page)).toHaveText("Alpha draft rename");
  const afterRename = await (
    await page.request.get(`/api/collection/named/collections/${authored.ids.alpha}?limit=1`)
  ).json();
  expect(afterRename.collectionId).toBe(before.collectionId);
  expect(afterRename.displayName).toBe("Alpha draft rename");
  expect(afterRename.activeSnapshotId).toBe(before.activeSnapshotId);
  expect(applyRequests).toBe(0);

  await page.getByRole("button", { name: /Back to collections/ }).click();
  await revealCollectionImport(page);
  // The pre-rename draft was discarded; the next Import starts empty on Text.
  await expect(collectionTextInput(page)).toHaveValue("");
  await expect(panel.getByRole("radio", { name: "Text", exact: true })).toBeChecked();
  await expect(panel.getByText(/Source: rename-draft\.csv/)).toHaveCount(0);
  await uploadOverviewCsv(page, "rename-fresh.csv", authored.csvEnglish);
  await chooseImportedDestination(page, authored.ids.alpha, "Alpha draft rename");
  const applied = await submitStagedImport(page);
  expect(applied.ok(), await applied.text()).toBeTruthy();
  expect((await applied.json()).state).toBe("applied");
  expect(applyRequests).toBe(1);
  const after = await (
    await page.request.get(`/api/collection/named/collections/${authored.ids.alpha}?limit=60`)
  ).json();
  expect(after.collectionId).toBe(before.collectionId);
  expect(after.displayName).toBe("Alpha draft rename");
});

test("hand-made binders are offered in CSV import and scoped details have no import box", async ({ page }) => {
  const authored = await fixture(page);
  const manualBefore = await (
    await page.request.get(`/api/collection/named/collections/${authored.ids.manual}?limit=1`)
  ).json();
  await page.goto("/#collection");
  const panel = await revealCollectionImport(page);
  await uploadOverviewCsv(page, "manual-destinations.csv", authored.csvEnglish);
  const optionLabels = await importedDestinationLabels(page);
  expect(optionLabels.some((label) => /^Alpha(?:, |$)/u.test(label))).toBe(true);
  expect(optionLabels.some((label) => /^Manual(?:, |$)/u.test(label))).toBe(true);
  await expect(panel.getByText(/Manual binders cannot receive a CSV import/i)).toHaveCount(0);

  await chooseImportedDestination(page, authored.ids.manual, "Manual");
  const manualApplied = await submitStagedImport(page);
  expect(manualApplied.ok(), await manualApplied.text()).toBeTruthy();
  expect((await manualApplied.json()).state).toBe("applied");
  await expectCollectionImportSucceeded(page, "now active in Manual.");
  const manualDetailResponse = await page.request.get(
    `/api/collection/named/collections/${authored.ids.manual}?limit=60`,
  );
  expect(manualDetailResponse.ok(), await manualDetailResponse.text()).toBeTruthy();
  const manualDetail = await manualDetailResponse.json();
  expect(manualDetail.kind).toBe("manual");
  expect(manualDetail.totalQuantity).toBe(manualBefore.totalQuantity + 3);
  expect(manualDetail.items).toEqual(
    expect.arrayContaining([expect.objectContaining({ quantity: 3, finish: "nonfoil", condition: "near_mint" })]),
  );

  await page.goto(`/#collection/named/${authored.ids.manual}`);
  await expect(detailTitle(page)).toHaveText("Manual");
  const detail = page.locator(".collection-page:not(.collection-overview):visible");
  await expect(detail.locator('input[type="file"], .collection-import-panel')).toHaveCount(0);
  await expect(detail.getByRole("button", { name: "Import", exact: true })).toHaveCount(0);

  const missingId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const missingResponse = await page.request.get(`/api/collection/named/collections/${missingId}?limit=60`);
  expect(missingResponse.status()).toBe(404);
  await page.goto(`/#collection/named/${missingId}`);
  await expect(page.locator(".collection-notice--error")).toContainText("Named collection not found");
  await expect(page).toHaveURL(new RegExp(missingId));
  await expect(page.getByRole("heading", { name: "Main collection", exact: true })).toHaveCount(0);
});
test("#collection/new opens the overview import overlay", async ({ page }) => {
  await fixture(page);
  await page.goto("/#collection/new");
  const anchor = collectionOptionsTrigger(page);
  await expect(anchor).toBeVisible();
  await expect(anchor).toHaveAccessibleName("Collection options");
  const panel = importPanel(page);
  await expect(panel).toBeVisible();
  await expect(panel.getByRole("heading", { name: "Import", exact: true })).toBeVisible();
  const textMode = panel.getByRole("radio", { name: "Text", exact: true });
  await expect(textMode).toBeChecked();
  // The modal keeps Tab inside the overlay.
  await page.keyboard.press("Tab");
  await expect(panel.locator(":focus")).toHaveCount(1);
});
test("empty imported files and whitespace drafts stay staged and OK states the reason", async ({ page }) => {
  const authored = await fixture(page);
  await page.goto("/#collection");
  const panel = await revealCollectionImport(page);
  const continueButton = collectionContinueButton(page);
  await expect(continueButton).toBeEnabled();

  // An empty local file is a failed read, not a valid empty import. It keeps
  // the draft; OK states why the sheet stays on this stage.
  await panel.getByLabel("From file", { exact: true }).setInputFiles({
    name: "empty.csv",
    mimeType: "text/csv",
    buffer: Buffer.from(""),
  });
  await expect(panel.getByRole("alert")).toContainText("The selected file is empty. The current input is kept.");
  await continueButton.click();
  await expect(panel.getByRole("alert")).toContainText("Add text or CSV first.");
  await expect(panel.getByRole("heading", { name: "Import", exact: true })).toBeVisible();
  await expect(panel.getByRole("heading", { name: "Choose a binder", exact: true })).toHaveCount(0);

  await panel.getByRole("radio", { name: "Text", exact: true }).check();
  await collectionTextInput(page).fill("   \n  ");
  await continueButton.click();
  await expect(panel.getByRole("alert")).toContainText("Add text or CSV first.");
  await expect(panel.getByRole("heading", { name: "Choose a binder", exact: true })).toHaveCount(0);

  // A real staged line passes OK; only then is a destination visible.
  await collectionTextInput(page).fill(`1 ${authored.cardName}`);
  await continueCollectionImport(page);
  await expect(panel.getByText("converted from text")).toBeVisible();
});

test("staged text, pasted CSV and file CSV save only after Continue, an explicit destination and Import", async ({
  page,
  context,
}, testInfo) => {
  test.setTimeout(120_000);
  const authored = await fixture(page);
  await ensureAuthoredPair(page, authored);
  let applyRequests = 0;
  page.on("request", (request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname === "/api/collection/named/import/apply")
      applyRequests += 1;
  });

  await page.goto("/#collection");
  const panel = await revealCollectionImport(page);
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: new URL(page.url()).origin });

  // Plain text uses the real quantity/name converter and is not a CSV payload.
  await panel.getByRole("radio", { name: "Text", exact: true }).check();
  await expect(collectionTextInput(page)).toBeVisible();
  await expect(collectionContinueButton(page)).toBeEnabled();
  await collectionTextInput(page).fill(`2 ${authored.cardName}`);
  await expect(collectionContinueButton(page)).toBeEnabled();
  expect(applyRequests, "typing text is local draft state").toBe(0);
  await continueCollectionImport(page);
  await expect(panel.getByText("converted from text")).toBeVisible();
  await expect(collectionImportButton(page)).toHaveCount(0);
  expect(applyRequests, "no destination choice means no write").toBe(0);
  const textName = `Staged text ${testInfo.project.name} ${Date.now()}`;
  await chooseNewName(page, textName);
  await expect(collectionCreateBinderButton(page)).toBeEnabled();
  expect(applyRequests, "a valid destination alone never writes").toBe(0);
  const textApplied = await submitStagedImport(page);
  expect(textApplied.ok(), await textApplied.text()).toBeTruthy();
  const textAppliedBody = await textApplied.json();
  expect(textAppliedBody.state).toBe("applied");
  // A set-less text line stores the Cards-tab default printing, so the binder
  // row has an exact printing rather than an Oracle-only placeholder.
  const textDetail = await (
    await page.request.get(`/api/collection/named/collections/${textAppliedBody.collectionId}?limit=60`)
  ).json();
  expect(textDetail.items[0]).toMatchObject({ printingId: authored.englishPrintingId, quantity: 2 });
  await expectCollectionImportSucceeded(page, `now active in ${textName}.`);
  const textOverview = await (await page.request.get("/api/collection/named/collections")).json();
  const textCollection = textOverview.collections.find(
    (collection: { displayName: string }) => collection.displayName === textName,
  );
  expect(textCollection.totalQuantity).toBe(2);

  // A pasted CSV payload is staged through the same Continue boundary. The
  // prior success closed the panel, so the shared disclosure must be reopened
  // explicitly before any control inside it is addressed.
  await revealCollectionImport(page);
  await panel.getByRole("radio", { name: "CSV file", exact: true }).check();
  await page.evaluate((csv) => navigator.clipboard.writeText(csv), authored.csvEnglish);
  await panel.getByRole("button", { name: "Paste", exact: true }).click();
  await expect(collectionCsvInput(page)).toHaveValue(authored.csvEnglish);
  await expect(panel.getByText(/Pasted from the clipboard/)).toBeVisible();
  await continueCollectionImport(page);
  await expect(panel.getByText(/Source: Pasted CSV/)).toBeVisible();
  await expect(collectionImportButton(page)).toHaveCount(0);
  expect(applyRequests, "pasted CSV stays inert before a destination").toBe(1);
  await chooseImportedDestination(page, authored.ids.alpha, "Alpha");
  expect(applyRequests).toBe(1);
  const pasteApplied = await submitStagedImport(page);
  expect(pasteApplied.ok(), await pasteApplied.text()).toBeTruthy();
  expect((await pasteApplied.json()).state).toBe("applied");
  await expectCollectionImportSucceeded(page, "now active in Alpha.");
  const alpha = await (
    await page.request.get(`/api/collection/named/collections/${authored.ids.alpha}?limit=1`)
  ).json();
  expect(alpha.totalQuantity).toBe(8);

  // A local CSV file needs Continue again after it replaces the input draft.
  const fileBinder = `Staged file ${testInfo.project.name} ${Date.now()}`;
  await stageCollectionFile(page, "staged-file.csv", authored.csvEnglish);
  await expect(panel.getByText(/Source: staged-file\.csv/)).toBeVisible();
  await chooseNewName(page, fileBinder);
  await expect(collectionCreateBinderButton(page)).toBeEnabled();
  expect(applyRequests, "the CSV file alone never writes").toBe(2);
  const fileApplied = await submitStagedImport(page);
  expect(fileApplied.ok(), await fileApplied.text()).toBeTruthy();
  expect((await fileApplied.json()).state).toBe("applied");
  await expectCollectionImportSucceeded(page, `now active in ${fileBinder}.`);
});

test("a text-imported binder exports the neutral CSV and re-imports with the same printing", async ({
  page,
}, testInfo) => {
  test.setTimeout(120_000);
  const authored = await fixture(page);
  await page.goto("/#collection");

  // A set-less text line gets the Cards-tab default printing, then the binder's
  // real export route must carry the neutral facts and re-import without loss.
  const panel = await revealCollectionImport(page);
  await panel.getByRole("radio", { name: "Text", exact: true }).check();
  await collectionTextInput(page).fill(`2 ${authored.cardName}`);
  await continueCollectionImport(page);
  const firstName = `Neutral export ${testInfo.project.name} ${Date.now()}`;
  await chooseNewName(page, firstName);
  const applied = await submitStagedImport(page);
  expect(applied.ok(), await applied.text()).toBeTruthy();
  const appliedBody = await applied.json();
  expect(appliedBody.state).toBe("applied");

  const exported = await page.request.get(
    `/api/collection/named/collections/${appliedBody.collectionId}/export.csv?format=generic-collection-csv`,
  );
  expect(exported.ok(), await exported.text()).toBeTruthy();
  expect(exported.headers()["x-mtg-tool-export-format"]).toBe("generic-collection-csv");
  const csv = await exported.text();
  expect(csv).toContain(
    "Name,Set code,Set name,Collector number,Foil,Rarity,Quantity,Scryfall ID,Purchase price,Condition,Language,Purchase price currency,Added,text_encoding",
  );
  expect(csv).not.toContain("ManaBox ID");
  const row = csv.trim().split("\r\n")[1]!.split(",");
  expect(row[0]).toBe(authored.cardName);
  expect(row[6]).toBe("2");
  expect(row[7]).toBe(authored.englishPrintingId);
  // Blank lot attributes take the D113 defaults; only the unknown purchase
  // price, currency and added date stay blank.
  expect(row[4]).toBe("normal");
  expect(row[9]).toBe("near_mint");
  expect(row[10]).toBe("en");
  for (const index of [8, 11, 12]) expect(row[index]).toBe("");

  // Re-import the exported file into another new binder as CSV, not plain text.
  await revealCollectionImport(page);
  await collectionImportPanel(page).getByRole("radio", { name: "CSV file", exact: true }).check();
  await stageCollectionFile(page, "neutral-round-trip.csv", csv);
  const secondName = `Neutral reimport ${testInfo.project.name} ${Date.now()}`;
  await chooseNewName(page, secondName);
  const reimported = await submitStagedImport(page);
  expect(reimported.ok(), await reimported.text()).toBeTruthy();
  const reimportedBody = await reimported.json();
  expect(reimportedBody.state).toBe("applied");
  const detail = await (
    await page.request.get(`/api/collection/named/collections/${reimportedBody.collectionId}?limit=60`)
  ).json();
  expect(detail.items).toHaveLength(1);
  expect(detail.items[0]).toMatchObject({
    printingId: authored.englishPrintingId,
    quantity: 2,
    finish: "nonfoil",
    condition: "near_mint",
    language: "en",
  });
});

test("overview Import is collapsed by default and starts fresh after Escape, click-out and warm navigation", async ({
  page,
}, testInfo) => {
  test.setTimeout(90_000);
  const authored = await fixture(page);
  await ensureAuthoredPair(page, authored);
  let previewRequests = 0;
  let applyRequests = 0;
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (request.method() === "POST" && path === "/api/collection/named/import/preview") previewRequests += 1;
    if (request.method() === "POST" && path === "/api/collection/named/import/apply") applyRequests += 1;
  });

  await page.goto("/#collection");
  const toggle = collectionOptionsTrigger(page);
  const region = collectionImportRegion(page);
  const panel = importPanel(page);
  await expect(collectionsRegion(page)).toBeVisible();
  await expect(toggle).toHaveAccessibleName("Collection options");
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(region).toBeHidden();
  await expect(panel, "the closed overlay is not in the page").toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath("import-disclosure-collapsed.png") });

  await revealCollectionImport(page);
  await expect(panel).toBeVisible();

  await uploadOverviewCsv(page, "disclosure.csv", authored.csvEnglish);
  await chooseImportedDestination(page, authored.ids.alpha, "Alpha");
  expect(previewRequests, "choosing a destination stays local").toBe(0);
  expect(applyRequests).toBe(0);

  // Escape ends the whole flow; the next Import starts empty on Text.
  await hideCollectionImport(page);
  await expect(toggle).toBeFocused();
  await expect(region).toBeHidden();
  await expect(panel).toHaveCount(0);
  await revealCollectionImport(page);
  await expect(collectionTextInput(page)).toHaveValue("");
  await expect(panel.getByRole("radio", { name: "Text", exact: true })).toBeChecked();
  await expect(panel.getByText(/Source:/)).toHaveCount(0);

  // Click-out of the chooser also discards the staged file and destination.
  await uploadOverviewCsv(page, "disclosure.csv", authored.csvEnglish);
  await chooseImportedDestination(page, authored.ids.alpha, "Alpha");
  await page.mouse.click(2, 2);
  await expect(panel).toHaveCount(0);
  await revealCollectionImport(page);
  await expect(collectionTextInput(page)).toHaveValue("");
  await expect(panel.getByRole("radio", { name: "Text", exact: true })).toBeChecked();

  // Warm navigation after an explicit dismissal does not revive the old draft.
  await uploadOverviewCsv(page, "disclosure.csv", authored.csvEnglish);
  await expect(panel.getByRole("heading", { name: "Choose a binder", exact: true })).toBeVisible();
  await hideCollectionImport(page);
  await page.getByRole("link", { name: "Cards", exact: true }).click();
  await expect(page).toHaveURL(/#cards$/);
  await page.getByRole("link", { name: "Collections", exact: true }).click();
  await expect(page).toHaveURL(/#collection$/);
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await revealCollectionImport(page);
  await expect(collectionTextInput(page)).toHaveValue("");
  await expect(panel.getByRole("radio", { name: "Text", exact: true })).toBeChecked();
  expect(previewRequests).toBe(0);
  expect(applyRequests).toBe(0);
});
test("overview Import CSV stays open with a truthful pending status while a guarded apply is in flight", async ({
  page,
}, testInfo) => {
  test.setTimeout(90_000);
  const authored = await fixture(page);
  await ensureAuthoredPair(page, authored);
  let applyRequests = 0;
  page.on("request", (request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname === "/api/collection/named/import/apply") {
      applyRequests += 1;
    }
  });

  await page.goto("/#collection");
  const panel = await revealCollectionImport(page);
  const anchor = collectionOptionsTrigger(page);
  const region = collectionImportRegion(page);
  const name = `Pending ${testInfo.project.name} ${Date.now()}`;
  await uploadOverviewCsv(page, "pending-apply.csv", `scryfall_id,quantity,finish\n${authored.printingId},3,foil\n`);
  await chooseNewName(page, name);

  let releaseApply: (() => void) | undefined;
  let applyCommitted: (() => void) | undefined;
  const committed = new Promise<void>((resolve) => (applyCommitted = resolve));
  await page.route(
    "**/api/collection/named/import/apply",
    async (route) => {
      const response = await route.fetch();
      applyCommitted?.();
      await new Promise<void>((resolve) => (releaseApply = resolve));
      await route.fulfill({ response }).catch(() => undefined);
    },
    { times: 1 },
  );
  const applyResponsePromise = waitForImportResponse(page);
  await startCollectionImport(page);
  await committed;
  expect(applyRequests).toBe(1);

  // A second click, Enter or programmatic submit while the guarded apply is in
  // flight must not dispatch another write.
  await page.keyboard.press("Enter");
  await page.locator(".collection-import-form").evaluate((form) => {
    (form as HTMLFormElement).requestSubmit();
    form.dispatchEvent(new SubmitEvent("submit", { bubbles: true, cancelable: true }));
  });
  await page.waitForTimeout(150);
  expect(applyRequests, "one guarded apply per Create").toBe(1);

  const pending = page.locator(".collection-import-pending");
  await expect(pending).toHaveText("Importing…");
  await expect(anchor).toHaveAttribute("aria-busy", "true");
  await expect(anchor).toBeEnabled();
  // The pending write stays visible: Escape cannot dismiss the overlay while
  // the guarded apply is in flight.
  await page.keyboard.press("Escape");
  await expect(panel).toBeVisible();

  // A new binder's presentation is saved after the apply receipt. The sheet
  // stays pending until that follow-up request settles.
  const presentationSaved = waitForImportedBinderPresentation(page, name);
  releaseApply?.();
  const applied = await applyResponsePromise;
  expect(applied.ok(), await applied.text()).toBeTruthy();
  await presentationSaved;
  // Once the guarded write succeeds the pending panel closes on its own; the
  // outcome moves to the overview and focus returns to the options anchor.
  await expectCollectionImportSucceeded(page, `now active in ${name}.`);
  await expect(pending).toHaveCount(0);
  await expect(anchor).toHaveAttribute("aria-busy", "false");
  await expect(anchor).toBeEnabled();
});
test("a failed apply clears progress, shows the error and allows a retry", async ({ page }, testInfo) => {
  test.setTimeout(90_000);
  const authored = await fixture(page);
  let applyRequests = 0;
  page.on("request", (request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname === "/api/collection/named/import/apply") {
      applyRequests += 1;
    }
  });
  await page.goto("/#collection");
  const panel = await revealCollectionImport(page);
  const name = `Retry apply ${testInfo.project.name} ${Date.now()}`;
  await uploadOverviewCsv(page, "retry-apply.csv", `scryfall_id,quantity,finish\n${authored.printingId},4,foil\n`);
  await chooseNewName(page, name);
  await page.route(
    "**/api/collection/named/import/apply",
    async (route) => {
      await route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({ error: "Authored apply failure" }),
      });
    },
    { times: 1 },
  );

  const failedResponse = waitForImportResponse(page);
  await startCollectionImport(page);
  expect((await failedResponse).status()).toBe(500);
  await expect(panel.getByRole("alert")).toContainText("Authored apply failure");
  await expect(page.locator(".collection-import-pending")).toHaveCount(0);
  await expect(panel).toBeVisible();
  expect(applyRequests).toBe(1);

  // The failed apply created nothing, so a retry starts from the create dialog.
  await chooseNewName(page, name);
  const retryResponse = await submitStagedImport(page);
  expect(retryResponse.ok(), await retryResponse.text()).toBeTruthy();
  expect((await retryResponse.json()).state).toBe("applied");
  expect(applyRequests).toBe(2);
  await expectCollectionImportSucceeded(page, `now active in ${name}.`);
});
test("detail has no import box and overview import fits required widths @mobile", async ({ page }, testInfo) => {
  test.setTimeout(90_000);
  const authored = await fixture(page);
  for (const hash of [`#collection/named/${authored.ids.alpha}`, "#collection/main"]) {
    await page.goto(`/${hash}`);
    const detail = page.locator(".collection-page:not(.collection-overview):visible");
    await expect(detail.locator(".collection-detail-title")).toBeVisible();
    await expect(detail.locator('input[type="file"], .collection-import-panel')).toHaveCount(0);
    await expect(detail.getByRole("button", { name: "Import", exact: true })).toHaveCount(0);
  }

  for (const width of [320, 390, 1280]) {
    await page.setViewportSize({ width, height: 844 });
    await page.goto("/#collection/new");
    await expect(page.locator(".collection-overview")).toBeVisible();
    await expect(collectionOptionsTrigger(page)).toBeVisible();
    await ensureCollectionInputStage(page);
    const panel = importPanel(page);
    await expect(panel).toBeVisible();
    const fileInput = panel.getByLabel("From file");
    await fileInput.focus();
    await expect(fileInput).toBeFocused();
    const dimensions = await page.evaluate(() => ({
      viewport: document.documentElement.clientWidth,
      scrollWidth: document.documentElement.scrollWidth,
    }));
    expect(dimensions.scrollWidth).toBeLessThanOrEqual(dimensions.viewport);
    const fileBox = await panel.locator(".collection-import-file-control").boundingBox();
    const continueBox = await collectionContinueButton(page).boundingBox();
    for (const box of [fileBox, continueBox]) {
      expect(box).not.toBeNull();
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(dimensions.viewport + 1);
    }

    await uploadOverviewCsv(page, "layout.csv", authored.csvEnglish);
    await chooseNewName(page, `Layout ${width} ${Date.now()}`);
    const importBox = await collectionCreateBinderButton(page).boundingBox();
    expect(importBox).not.toBeNull();
    expect(importBox!.x).toBeGreaterThanOrEqual(0);
    expect(importBox!.x + importBox!.width).toBeLessThanOrEqual(dimensions.viewport + 1);
    await page.screenshot({ path: testInfo.outputPath(`overview-import-${width}.png`), fullPage: true });
    // Return to the chooser so the next width starts from the same fresh surface.
    await page.keyboard.press("Escape");
    await expect(collectionNewBinderDialog(page)).toHaveCount(0);
  }
});
test("delayed clipboard after hide and tab return cannot overwrite a newer typed or file draft", async ({
  page,
  context,
}) => {
  test.setTimeout(90_000);
  const authored = await fixture(page);
  await page.goto("/#collection");
  const panel = await revealCollectionImport(page);
  await panel.getByRole("radio", { name: "CSV file", exact: true }).check();
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: new URL(page.url()).origin });

  const holdClipboard = async (text: string) => {
    await page.evaluate((clipboardText) => {
      const state = window as unknown as { __releaseClipboard?: () => void };
      Object.defineProperty(navigator.clipboard, "readText", {
        configurable: true,
        value: () =>
          new Promise<string>((resolve) => {
            state.__releaseClipboard = () => resolve(clipboardText);
          }),
      });
    }, text);
  };
  const releaseClipboard = async () => {
    await page.evaluate(() => {
      const state = window as unknown as { __releaseClipboard?: () => void };
      state.__releaseClipboard?.();
      state.__releaseClipboard = undefined;
    });
  };
  const paste = panel.getByRole("button", { name: "Paste", exact: true });
  const anchor = collectionOptionsTrigger(page);

  await holdClipboard("quantity,name\n1,Delayed clipboard\n");
  await paste.click();
  await expect(anchor).toHaveAttribute("aria-busy", "true");
  await page.evaluate(() => {
    location.hash = "#cards";
  });
  await expect(page).toHaveURL(/#cards$/);
  await page.evaluate(() => {
    // #collection/new reopens the retained sheet while the clipboard read is
    // still pending; the options Import action is disabled until it settles.
    location.hash = "#collection/new";
  });
  await expect(page).toHaveURL(/#collection\/new$/);
  await expect(panel).toBeVisible();
  await expect(collectionCsvInput(page)).toHaveValue("");
  const typedDraft = `1 ${authored.cardName}`;
  await collectionCsvInput(page).fill(typedDraft);
  await releaseClipboard();
  await expect(collectionCsvInput(page)).toHaveValue(typedDraft);
  await expect(panel.locator(".collection-import-source-summary")).toContainText("Typed CSV");
  await expect(panel.getByText(/Source: Pasted CSV/)).toHaveCount(0);

  const fileContents = `scryfall_id,quantity,finish\n${authored.printingId},2,foil\n`;
  await holdClipboard("quantity,name\n1,Delayed clipboard\n");
  await paste.click();
  await expect(anchor).toHaveAttribute("aria-busy", "true");
  await page.evaluate(() => {
    location.hash = "#cards";
  });
  await page.evaluate(() => {
    location.hash = "#collection/new";
  });
  await expect(page).toHaveURL(/#collection\/new$/);
  await expect(panel).toBeVisible();
  await expect(collectionCsvInput(page)).toHaveValue(`1 ${authored.cardName}`);
  await collectionCsvFileInput(page).setInputFiles({
    name: "newer-file.csv",
    mimeType: "text/csv",
    buffer: Buffer.from(fileContents),
  });
  await expect(panel.locator(".collection-import-source-summary")).toContainText("Source: newer-file.csv");
  await releaseClipboard();
  await expect(panel.locator(".collection-import-source-summary")).toContainText("Source: newer-file.csv");
  await expect(collectionCsvInput(page)).toHaveValue(fileContents);
  await expect(panel.getByText(/Source: Pasted CSV/)).toHaveCount(0);
});
test("Enter in the destination search cannot preview or apply before choosing a binder", async ({ page }) => {
  test.setTimeout(90_000);
  const authored = await fixture(page);
  await ensureAuthoredPair(page, authored);
  let previewRequests = 0;
  let applyRequests = 0;
  page.on("request", (request) => {
    if (request.method() !== "POST") return;
    const path = new URL(request.url()).pathname;
    if (path === "/api/collection/named/import/preview") previewRequests += 1;
    if (path === "/api/collection/named/import/apply") applyRequests += 1;
  });

  await page.goto("/#collection");
  await revealCollectionImport(page);
  await uploadOverviewCsv(page, "enter-guard.csv", `scryfall_id,quantity,finish\n${authored.printingId},4,foil\n`);

  const search = collectionDestinationSearch(page);
  await search.fill("al");
  await search.press("Enter");
  expect(previewRequests, "Enter in the destination search is not Import").toBe(0);
  expect(applyRequests).toBe(0);

  await chooseImportedDestination(page, authored.ids.alpha, "Alpha");
  const applyResponse = waitForImportResponse(page);
  await startCollectionImport(page);
  const response = await applyResponse;
  expect(response.ok(), await response.text()).toBeTruthy();
  expect(previewRequests).toBe(1);
  expect(applyRequests).toBe(1);
});
test("the disclosure cannot collapse during a pending guarded review before its automatic apply", async ({
  page,
}, testInfo) => {
  test.setTimeout(90_000);
  const authored = await fixture(page);
  let previewRequests = 0;
  page.on("request", (request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname === "/api/collection/named/import/preview") {
      previewRequests += 1;
    }
  });
  await page.goto("/#collection");
  await revealCollectionImport(page);
  const anchor = collectionOptionsTrigger(page);
  await uploadOverviewCsv(page, "review-pending.csv", authored.csvEnglish);
  await chooseNewName(page, `Review pending ${testInfo.project.name} ${Date.now()}`);

  const releasePreview = Promise.withResolvers<void>();
  const previewFetched = Promise.withResolvers<void>();
  await page.route(
    "**/api/collection/named/import/preview",
    async (route) => {
      const response = await route.fetch();
      previewFetched.resolve();
      await releasePreview.promise;
      await route.fulfill({ response });
    },
    { times: 1 },
  );
  const previewResponse = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname === "/api/collection/named/import/preview",
  );
  const applyResponse = waitForImportResponse(page);
  await startCollectionImport(page);
  await previewFetched.promise;
  const pending = page.locator(".collection-import-pending");
  await expect(pending).toHaveText("Checking…");
  await expect(anchor).toHaveAttribute("aria-busy", "true");
  await expect(anchor).toBeEnabled();
  await expect(importPanel(page)).toBeVisible();
  await expect(collectionStageCancel(page)).toBeDisabled();
  // The progress dialog (not Escape) owns Cancel while the check is pending.
  await expect(importPanel(page)).toBeVisible();
  expect(previewRequests).toBe(1);

  releasePreview.resolve();
  const reviewed = await previewResponse;
  expect(reviewed.ok(), await reviewed.text()).toBeTruthy();
  const response = await applyResponse;
  expect(response.ok(), await response.text()).toBeTruthy();
  expect((await response.json()).state).toBe("applied");
  await expectCollectionImportSucceeded(page, "now active");
  await expect(pending).toHaveCount(0);
  await expect(anchor).toHaveAttribute("aria-busy", "false");
  await expect(anchor).toBeEnabled();
});
test("collection rename uses the title-line pencil and compact inherited editor at narrow widths @mobile", async ({
  page,
}, testInfo) => {
  const authored = await fixture(page);
  const measurements: unknown[] = [];
  await setCollectionName(page.request, authored.ids.manual, "Long collection name ".repeat(4).trim());
  for (const width of [320, 390, 1280]) {
    await page.setViewportSize({ width, height: 844 });
    await page.goto(`/#collection/named/${authored.ids.manual}`);
    const title = detailTitle(page);
    const titleRow = page.locator(".collection-title-row");
    const pencil = page.getByRole("button", { name: "Rename", exact: true });
    await expect(pencil).toHaveAttribute("title", "Rename collection");
    await expect(pencil.locator('span .ui-icon[data-icon="pencil"]')).toHaveCount(1);
    const original = await title.textContent();
    const viewTitle = await renameLayoutMetrics(title);
    const viewFirstLine = await renameFirstLineTop(title);
    const viewPencil = await renameLayoutMetrics(pencil);
    await pencil.click();
    const form = page.locator(".collection-rename-form");
    const input = form.getByLabel("Collection name");
    const save = form.locator('button[type="submit"]');
    const cancel = form.locator('button[title="Cancel"]');
    await expect(input).toBeFocused();
    await expect(titleRow).toHaveClass(/collection-title-row--editing/);
    expect(await title.evaluate((element) => getComputedStyle(element).visibility)).toBe("hidden");
    const editTitle = await renameLayoutMetrics(title);
    const editFirstLine = await renameFirstLineTop(title);
    const inputFirstLine = await renameFirstLineTop(input);
    const editInput = await renameLayoutMetrics(input);
    const editSave = await renameLayoutMetrics(save);
    const editCancel = await renameLayoutMetrics(cancel);
    // A wrapped name still occupies its exact view height while hidden, so the
    // editor actions keep the same top edge instead of jumping upward.
    expectSameRenameBox(editTitle, viewTitle);
    expect(editFirstLine.lineTop).toBeCloseTo(viewFirstLine.lineTop, 1);
    expect(inputFirstLine.lineTop).toBeCloseTo(editFirstLine.lineTop, 1);
    expect(editInput.fontFamily).toBe(viewTitle.fontFamily);
    expect(editInput.fontSize).toBe(viewTitle.fontSize);
    expect(editInput.fontWeight).toBe(viewTitle.fontWeight);
    expect(editInput.lineHeight).toBe(viewTitle.lineHeight);
    for (const action of [editSave, editCancel]) {
      expect(action.top).toBeCloseTo(viewPencil.top, 1);
      expect(action.width).toBe(36);
      expect(action.height).toBe(36);
    }
    await expect(save.locator('span .ui-icon[data-icon="check"]')).toHaveCount(1);
    await expect(cancel.locator('span .ui-icon[data-icon="close"]')).toHaveCount(1);
    const bounds = await form.evaluate((element) => ({
      viewport: innerWidth,
      scrollWidth: document.documentElement.scrollWidth,
      fields: Array.from(element.querySelectorAll("input,button")).map((field) => {
        const rect = field.getBoundingClientRect();
        return { left: rect.left, right: rect.right, width: rect.width, height: rect.height };
      }),
    }));
    expect(bounds.scrollWidth).toBeLessThanOrEqual(width);
    for (const field of bounds.fields) {
      expect(field.left).toBeGreaterThanOrEqual(0);
      expect(field.right).toBeLessThanOrEqual(width);
      expect(field.width).toBeGreaterThan(0);
    }
    measurements.push({
      width,
      view: { title: viewTitle, firstLine: viewFirstLine, pencil: viewPencil },
      edit: {
        title: editTitle,
        firstLine: editFirstLine,
        input: editInput,
        inputFirstLine,
        save: editSave,
        cancel: editCancel,
      },
    });
    if (width === 320) {
      expect((await new AxeBuilder({ page }).include(".collection-detail-header").analyze()).violations).toEqual([]);
      await page.screenshot({ path: testInfo.outputPath(`editor-${testInfo.project.name}.png`) });
    }
    await input.fill("Uncommitted draft");
    await input.press("Escape");
    await expect(form).toHaveCount(0);
    await expect(pencil).toBeFocused();
    await expect(title).toHaveText(original ?? "");
    expect(await title.evaluate((element) => getComputedStyle(element).visibility)).toBe("visible");
    await pencil.click();
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(pencil).toBeFocused();
  }
  await testInfo.attach("rename-multiline-geometry", {
    body: JSON.stringify(measurements, null, 2),
    contentType: "application/json",
  });
});

test("collection rename keeps one title baseline and stable action geometry across pending, failed, and cancelled edits @mobile", async ({
  page,
}, testInfo) => {
  const authored = await fixture(page);
  const original = "Rename Geometry";
  const measurements: unknown[] = [];
  await setCollectionName(page.request, authored.ids.manual, original);

  for (const width of [1280, 390, 320]) {
    await setCollectionName(page.request, authored.ids.manual, original);
    await page.setViewportSize({ width, height: 844 });
    await page.goto(`/#collection/named/${authored.ids.manual}`);

    const title = detailTitle(page);
    const titleRow = page.locator(".collection-title-row");
    const pencil = page.getByRole("button", { name: "Rename", exact: true });
    await expect(title).toHaveText(original);
    const viewTitle = await renameLayoutMetrics(title);
    const viewFirstLine = await renameFirstLineTop(title);
    const viewPencil = await renameLayoutMetrics(pencil);
    expect(viewPencil.width).toBe(36);
    expect(viewPencil.height).toBe(36);

    await pencil.click();
    const form = page.locator(".collection-rename-form");
    const input = form.getByLabel("Collection name");
    const save = form.locator('button[type="submit"]');
    const cancel = form.locator('button[title="Cancel"]');
    await expect(input).toBeFocused();
    await expect(titleRow).toHaveClass(/collection-title-row--editing/);

    const editTitle = await renameLayoutMetrics(title);
    const editFirstLine = await renameFirstLineTop(title);
    const inputFirstLine = await renameFirstLineTop(input);
    const editInput = await renameLayoutMetrics(input);
    const editSave = await renameLayoutMetrics(save);
    const editCancel = await renameLayoutMetrics(cancel);

    // Opening the editor must not change the title type, first-line baseline,
    // title block height, or the 36px action row.
    expectSameRenameBox(editTitle, viewTitle);
    expect(editFirstLine.lineTop).toBeCloseTo(viewFirstLine.lineTop, 1);
    expect(inputFirstLine.lineTop).toBeCloseTo(editFirstLine.lineTop, 1);
    expect(editInput.fontFamily).toBe(viewTitle.fontFamily);
    expect(editInput.fontSize).toBe(viewTitle.fontSize);
    expect(editInput.fontWeight).toBe(viewTitle.fontWeight);
    expect(editInput.lineHeight).toBe(viewTitle.lineHeight);
    expect(editInput.width).toBeGreaterThanOrEqual(viewTitle.width);
    expect(editInput.height).toBe(viewPencil.height);
    for (const action of [editSave, editCancel]) {
      expect(action.width).toBe(36);
      expect(action.height).toBe(36);
      expect(action.top).toBeCloseTo(viewPencil.top, 1);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);

    // Hold the write, then return an authored failure. The form must keep the
    // draft/controls, restore focus when busy clears, and not move its boxes.
    let releaseRename: (() => void) | undefined;
    let renameRequestStarted: (() => void) | undefined;
    const renameStarted = new Promise<void>((resolve) => (renameRequestStarted = resolve));
    const path = `/api/collection/named/collections/${authored.ids.manual}`;
    await page.route(`**${path}`, async (route) => {
      if (route.request().method() !== "PATCH") return route.continue();
      renameRequestStarted?.();
      await new Promise<void>((resolve) => (releaseRename = resolve));
      await route.fulfill({
        status: 409,
        contentType: "application/json",
        body: JSON.stringify({ error: "Authored rename failure" }),
      });
    });

    await input.fill("Rename Geometry Draft");
    await save.click();
    await renameStarted;
    await expect(input).toBeDisabled();
    await expect(save).toBeDisabled();
    await expect(cancel).toBeDisabled();
    await expect(input).toHaveValue("Rename Geometry Draft");
    const busyInput = await renameLayoutMetrics(input);
    expectSameRenameBox(busyInput, editInput);
    expect(busyInput.fontSize).toBe(editInput.fontSize);
    expect(busyInput.lineHeight).toBe(editInput.lineHeight);
    expectSameRenameBox(await renameLayoutMetrics(save), editSave);
    expectSameRenameBox(await renameLayoutMetrics(cancel), editCancel);

    releaseRename?.();
    const error = form.locator(".collection-rename-error");
    await expect(error).toContainText("Authored rename failure");
    await expect(input).toHaveValue("Rename Geometry Draft");
    await expect(input).toBeFocused();
    await expect(title).toHaveText(original);
    const failedInput = await renameLayoutMetrics(input);
    const failedTitle = await renameLayoutMetrics(title);
    expectSameRenameBox(failedInput, editInput);
    expect(failedInput.fontSize).toBe(editInput.fontSize);
    expect(failedInput.lineHeight).toBe(editInput.lineHeight);
    expectSameRenameBox(failedTitle, viewTitle);
    expectSameRenameBox(await renameLayoutMetrics(save), editSave);
    expectSameRenameBox(await renameLayoutMetrics(cancel), editCancel);
    const failedSave = await renameLayoutMetrics(save);
    const failedCancel = await renameLayoutMetrics(cancel);
    if (width === 320) {
      await page.screenshot({
        path: testInfo.outputPath(`rename-error-320-${testInfo.project.name}.png`),
      });
    }

    await cancel.click();
    await expect(form).toHaveCount(0);
    await expect(error).toHaveCount(0);
    await expect(pencil).toBeFocused();
    await expect(title).toHaveText(original);
    const cancelledPencil = await renameLayoutMetrics(pencil);
    expectSameRenameBox(cancelledPencil, viewPencil);
    measurements.push({
      width,
      view: { title: viewTitle, firstLine: viewFirstLine, pencil: viewPencil },
      edit: {
        title: editTitle,
        firstLine: editFirstLine,
        input: editInput,
        inputFirstLine,
        save: editSave,
        cancel: editCancel,
      },
      pending: { input: busyInput },
      failed: { title: failedTitle, input: failedInput, save: failedSave, cancel: failedCancel },
      cancelled: { pencil: cancelledPencil },
    });
    await page.unroute(`**${path}`);
  }
  await testInfo.attach("rename-state-geometry", {
    body: JSON.stringify(measurements, null, 2),
    contentType: "application/json",
  });
});

test("automatic default printings stay deferred and publish only on explicit Import", async ({ page }, testInfo) => {
  test.setTimeout(120_000);
  const authored = await fixture(page);
  await ensureAuthoredPair(page, authored);
  const draftName = `Chosen ${testInfo.project.name} ${Date.now()}`;
  const csv = `quantity,name\n2,${authored.cardName}\n1,${authored.cardName}\n`;
  let previewRequests = 0;
  const applyRequests: PrintingApplyBody[] = [];
  page.on("request", (request) => {
    if (request.method() !== "POST") return;
    const path = new URL(request.url()).pathname;
    if (path === "/api/collection/named/import/preview") previewRequests += 1;
    if (path === "/api/collection/named/import/apply") {
      applyRequests.push(request.postDataJSON() as PrintingApplyBody);
    }
  });

  await page.goto("/#collection");
  const panel = await revealCollectionImport(page);
  await uploadOverviewCsv(page, "chosen-printing.csv", csv);
  await chooseNewName(page, draftName);
  await page.waitForTimeout(150);
  // A local file and destination name are draft state only.
  expect(previewRequests, "file and name selection are local-only").toBe(0);
  expect(applyRequests).toHaveLength(0);
  await expect(collectionCreateBinderButton(page)).toBeEnabled();
  await expect(panel.getByRole("button", { name: "Printing choices", exact: true })).toHaveCount(0);

  // Import into the new binder so the default-printing assertions are not
  // diluted by Alpha's own copies; a repeat adds the same file again.
  const applyResponse = await submitStagedImport(page);
  expect(applyResponse.ok(), await applyResponse.text()).toBeTruthy();
  const applied = await applyResponse.json();
  expect(applied.state).toBe("applied");
  expect(applied.quantity).toBe(3);
  expect(applyRequests).toHaveLength(1);
  const body = applyRequests[0]!;
  expect(body.csv).toBe(csv);
  expect(body.corrections).toEqual([]);

  const collectionId = applied.collectionId as string;
  expect(collectionId).not.toBe(authored.ids.alpha);
  const pageResult = await (
    await page.request.get(`/api/collection/named/collections/${collectionId}?limit=60`)
  ).json();
  expect(pageResult.totalQuantity).toBe(3);
  expect(pageResult.items).toHaveLength(2);
  const items = pageResult.items as Array<Record<string, unknown> & { quantity: number }>;
  for (const item of items) {
    expect(item.printingId).toBe(authored.englishPrintingId);
    expect(item.condition).toBe("near_mint");
    expect(item.finish).toBe("nonfoil");
    expect(item.language).toBe("en");
  }
  expect(items.map((item) => item.quantity).sort()).toEqual([1, 2]);

  // The same names-only file and destination add the file again.
  await uploadOverviewCsv(page, "chosen-printing.csv", csv);
  await chooseImportedDestination(page, collectionId, draftName);
  const repeatResponse = await submitStagedImport(page);
  expect(repeatResponse.ok(), await repeatResponse.text()).toBeTruthy();
  const repeated = await repeatResponse.json();
  expect(repeated.state).toBe("applied");
  expect(repeated.snapshotId).not.toBe(applied.snapshotId);
  await expectCollectionImportSucceeded(page, `now active in ${draftName}.`);
  const afterRepeat = await (
    await page.request.get(`/api/collection/named/collections/${collectionId}?limit=60`)
  ).json();
  expect(afterRepeat.totalQuantity).toBe(6);
  expect(afterRepeat.items).toHaveLength(4);
  expect(afterRepeat.activeSnapshotId).toBe(repeated.snapshotId);
});

test("wrong explicit printings show an error without applying and a corrected selector applies", async ({ page }) => {
  test.setTimeout(120_000);
  const authored = await fixture(page);
  await ensureAuthoredPair(page, authored);
  const name = `Wrong selector ${Date.now()}`;
  const blockedText = `2 ${authored.cardName} (TST) 999`;
  let applyRequests = 0;
  page.on("request", (request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname === "/api/collection/named/import/apply") {
      applyRequests += 1;
    }
  });

  await page.goto("/#collection");
  const panel = await revealCollectionImport(page);
  await ensureCollectionInputStage(page);
  await panel.getByRole("radio", { name: "Text", exact: true }).check();
  await collectionTextInput(page).fill(blockedText);
  const validation = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" && new URL(response.url()).pathname === "/api/collection/import/validate",
  );
  await collectionContinueButton(page).click();
  expect((await validation).status()).toBe(200);
  await expect(panel.getByRole("alert")).toContainText(/Nothing has been imported/i);
  await expect(panel.locator(".review-panel, .import-preview, .warning-check")).toHaveCount(0);
  await expect(panel.getByRole("heading", { name: "Import", exact: true })).toBeVisible();
  await expect(panel.getByRole("heading", { name: "Choose a binder", exact: true })).toHaveCount(0);
  expect(applyRequests, "a wrong explicit selector cannot fall back to a default").toBe(0);

  // The source text is retained; correcting the explicit printing is the only
  // path to a later explicit Import.
  await expect(collectionTextInput(page)).toHaveValue(blockedText);
  await collectionTextInput(page).fill(`2 ${authored.cardName} (TST) 002a`);
  await continueCollectionImport(page);
  await chooseNewName(page, name);
  await expect(panel.getByRole("button", { name: "Printing choices", exact: true })).toHaveCount(0);
  const appliedResponse = await submitStagedImport(page);
  expect(appliedResponse.ok(), await appliedResponse.text()).toBeTruthy();
  const applied = await appliedResponse.json();
  expect(applied.state).toBe("applied");
  expect(applied.collectionId).not.toBe(authored.ids.alpha);
  expect(applyRequests).toBe(1);
  const detail = await (
    await page.request.get(`/api/collection/named/collections/${applied.collectionId}?limit=60`)
  ).json();
  expect(detail.collectionId).toBe(applied.collectionId);
  expect(detail.displayName).toBe(name);
  expect(detail.totalQuantity).toBe(2);
  expect(detail.items).toHaveLength(1);
  expect(detail.items[0].printingId).toBe(authored.englishPrintingId);
  const alphaAfter = await (
    await page.request.get(`/api/collection/named/collections/${authored.ids.alpha}?limit=60`)
  ).json();
  expect(alphaAfter.totalQuantity).toBe(5);
  expect(alphaAfter.items).toHaveLength(1);
  expect(alphaAfter.items[0]).toMatchObject({ printingId: authored.printingId, quantity: 5 });
});

test("a trailing set-code parenthetical without a collector stays literal and blocks import", async ({ page }) => {
  test.setTimeout(90_000);
  const authored = await fixture(page);
  await ensureAuthoredPair(page, authored);
  const text = `2 ${authored.cardName} (TST)`;
  const validationBodies: Array<{ csv: string }> = [];
  let validationRequests = 0;
  let applyRequests = 0;
  page.on("request", (request) => {
    if (request.method() !== "POST") return;
    const path = new URL(request.url()).pathname;
    if (path === "/api/collection/import/validate") {
      validationRequests += 1;
      validationBodies.push(request.postDataJSON() as { csv: string });
    }
    if (path === "/api/collection/named/import/apply") applyRequests += 1;
  });

  await page.goto("/#collection");
  const panel = await revealCollectionImport(page);
  await panel.getByRole("radio", { name: "Text", exact: true }).check();
  await collectionTextInput(page).fill(text);
  const validation = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" && new URL(response.url()).pathname === "/api/collection/import/validate",
  );
  await collectionContinueButton(page).click();
  expect((await validation).status()).toBe(200);
  expect(validationRequests).toBe(1);
  expect(validationBodies, "the literal name with its parenthetical reaches validation on OK").toHaveLength(1);
  expect(validationBodies[0]!.csv).toBe(`quantity,name\n2,${authored.cardName} (TST)\n`);
  expect(validationBodies[0]!.csv).toContain("(TST)");

  await expect(panel.getByRole("alert")).toContainText(/Nothing has been imported/i);
  await expect(panel.locator(".review-panel, .import-preview, .warning-check")).toHaveCount(0);
  await expect(panel.getByRole("heading", { name: "Import", exact: true })).toBeVisible();
  await expect(panel.getByRole("heading", { name: "Choose a binder", exact: true })).toHaveCount(0);
  expect(applyRequests, "an unmatched literal name cannot fall back to a default printing").toBe(0);
  await expect(collectionTextInput(page)).toHaveValue(text);
});

test("explicit CSV printings are honored without a normal printing picker", async ({ page }, testInfo) => {
  test.setTimeout(90_000);
  const authored = await fixture(page);
  await ensureAuthoredPair(page, authored);
  let applyRequests = 0;
  const applyBodies: PrintingApplyBody[] = [];
  page.on("request", (request) => {
    if (request.method() !== "POST" || !new URL(request.url()).pathname.endsWith("/import/apply")) return;
    applyRequests += 1;
    applyBodies.push(request.postDataJSON() as PrintingApplyBody);
  });

  await page.goto("/#collection");
  const panel = await revealCollectionImport(page);
  const csv = `quantity,name,set_code,collector_number,finish,language\n1,${authored.cardName},TST,001★,foil,ja\n1,${authored.cardName},TST,002a,nonfoil,en\n`;
  const name = `Explicit ${testInfo.project.name} ${Date.now()}`;
  await uploadOverviewCsv(page, "explicit-printings.csv", csv);
  await chooseNewName(page, name);
  await expect(panel.getByRole("button", { name: "Printing choices", exact: true })).toHaveCount(0);
  const appliedResponse = await submitStagedImport(page);
  expect(appliedResponse.ok(), await appliedResponse.text()).toBeTruthy();
  const applied = await appliedResponse.json();
  expect(applied.state).toBe("applied");
  expect(applied.collectionId).not.toBe(authored.ids.alpha);
  expect(applyRequests).toBe(1);
  expect(applyBodies[0]!.corrections).toEqual([]);

  const detail = await (
    await page.request.get(`/api/collection/named/collections/${applied.collectionId}?limit=60`)
  ).json();
  expect(detail.collectionId).toBe(applied.collectionId);
  expect(detail.displayName).toBe(name);
  expect(detail.totalQuantity).toBe(2);
  expect(detail.items).toHaveLength(2);
  const items = detail.items as Array<{
    printingId: string;
    finish?: string;
    language?: string;
    quantity: number;
  }>;
  expect(items.map((item) => item.printingId).sort()).toEqual([authored.printingId, authored.englishPrintingId].sort());
  const japanese = items.find((item) => item.printingId === authored.printingId)!;
  expect(japanese).toMatchObject({ finish: "foil", language: "ja", quantity: 1 });
  const english = items.find((item) => item.printingId === authored.englishPrintingId)!;
  expect(english).toMatchObject({ finish: "nonfoil", language: "en", quantity: 1 });
  const alphaAfter = await (
    await page.request.get(`/api/collection/named/collections/${authored.ids.alpha}?limit=60`)
  ).json();
  expect(alphaAfter.totalQuantity).toBe(5);
  expect(alphaAfter.items).toHaveLength(1);
  expect(alphaAfter.items[0]).toMatchObject({ printingId: authored.printingId, quantity: 5 });
});

test("rapid overview navigation ignores abandoned physical reads and recovers a compact transport warning @mobile", async ({
  page,
}) => {
  const authored = await fixture(page);
  await ensureAuthoredPair(page, authored);
  const projection = {
    state: "available",
    sourceHeads: [],
    ownedQuantity: 0,
    binderQuantity: 0,
    registeredQuantity: 0,
    locations: [],
  };
  let reads = 0;
  let hold = false;
  let fail = false;
  let announce!: () => void;
  let release!: () => void;
  const started = new Promise<void>((resolve) => {
    announce = resolve;
  });
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/api/physical/locations", async (route) => {
    reads++;
    if (hold) {
      hold = false;
      announce();
      await held;
      await route.fulfill({ json: projection }).catch(() => undefined);
    } else if (fail) {
      fail = false;
      await route.abort("failed");
    } else await route.fulfill({ json: projection });
  });
  await page.goto("/#collection");
  const overview = page.locator(".collection-overview");
  // A binder's tooltip reports its available copies only while the physical counts are loaded.
  const alphaLink = () => collectionsRegion(page).getByRole("link", { name: "Alpha", exact: true });
  await expect(alphaLink()).toBeVisible();
  hold = true;
  await collectionsRegion(page).getByRole("link", { name: "Alpha", exact: true }).click();
  await page.getByRole("button", { name: /Back to collections/ }).click();
  await started;
  await collectionsRegion(page).getByRole("link", { name: "Alpha", exact: true }).click();
  await page.getByRole("button", { name: /Back to collections/ }).click();
  await expect.poll(() => reads).toBe(3);
  await expect(overview.getByText("Updating copy location counts.", { exact: true })).toHaveCount(0);
  release();
  await expect(overview.getByRole("alert")).toHaveCount(0);
  await expect(alphaLink()).toBeVisible();
  fail = true;
  await collectionsRegion(page).getByRole("link", { name: "Alpha", exact: true }).click();
  await page.getByRole("button", { name: /Back to collections/ }).click();
  const warning = overview.getByRole("alert");
  await expect(warning).toContainText("Copy counts unavailable. Could not reach the local service.");
  await expect(collectionsRegion(page).getByRole("heading", { name: "Alpha", exact: true })).toBeVisible();
  expect((await warning.boundingBox())!.height).toBeLessThan(160);
  await warning.getByRole("button", { name: "Retry copy locations" }).click();
  await expect(warning).toHaveCount(0);
  await expect(alphaLink()).toBeVisible();
});

test("automatic backup reminder follows a real import and keeps its opt-out @mobile", async ({ page }) => {
  const authored = await fixture(page);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.route("**/api/system/backup/auto/status", (route) =>
    route.fulfill({
      json: { supported: true, enabled: false, state: "idle" },
    }),
  );
  await page.goto("/#collection");
  const notice = page.getByRole("complementary", { name: "Automatic backup reminder" });
  await expect(notice).toHaveCount(0);
  await uploadOverviewCsv(page, "reminder.csv", authored.csvTwo);
  await chooseImportedDestination(page, authored.ids.alpha, "Alpha");
  expect((await submitStagedImport(page)).ok()).toBeTruthy();
  await expect(notice).toBeVisible();
  const directory = await (await page.request.get("/api/decks")).json();
  const created = await page.request.post("/api/decks", {
    headers: await writeHeaders(page.request),
    data: { title: "Reminder geometry deck", expectedCatalogReview: directory.catalogReview },
  });
  expect(created.ok(), await created.text()).toBeTruthy();
  const saved = await created.json();
  await page.evaluate((deckId: string) => {
    window.location.hash = `#decks/${deckId}`;
  }, saved.document.deckId);
  // Undo/redo only shows in Build mode (D117).
  await page.getByRole("button", { name: "Build mode", exact: true }).click();
  await page.getByRole("button", { name: "Edit deck name" }).click();
  await page.getByRole("textbox", { name: "Deck name" }).fill(`Backup reminder ${test.info().project.name}`);
  await page.getByRole("button", { name: "Save deck name" }).click();
  const history = page.getByRole("group", { name: "Undo or redo the latest deck change" });
  await expect(history).toBeVisible();
  for (const width of [1280, 320]) {
    await page.setViewportSize({ width, height: 844 });
    const box = await notice.boundingBox();
    const historyBox = await history.boundingBox();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(width);
    expect(box!.y).toBeGreaterThan(400);
    expect(box!.y + box!.height).toBeLessThan(historyBox!.y);
  }
  await notice.getByLabel("Never remind me").focus();
  await page.keyboard.press("Space");
  await expect(notice).toContainText("You could lose your collection and decks if something goes wrong.");
  expect((await new AxeBuilder({ page }).include(".automatic-backup-reminder").analyze()).violations).toEqual([]);
  await notice.getByRole("button", { name: "Open backup settings" }).focus();
  await page.keyboard.press("Enter");
  await expect(page.locator('[data-maintenance-view="backups"]')).toBeVisible();
  await expect
    .poll(() => page.locator("#settings-overlay").evaluate((el) => el.contains(document.activeElement)))
    .toBe(true);
  await closeMaintenance(page);
  await page.evaluate(() => sessionStorage.clear());
  await page.reload();
  await page.getByRole("link", { name: "Collections", exact: true }).click();
  await expect(notice).toHaveCount(0);
  await uploadOverviewCsv(page, "reminder-again.csv", authored.csvFive);
  await chooseImportedDestination(page, authored.ids.alpha, "Alpha");
  expect((await submitStagedImport(page)).ok()).toBeTruthy();
  await expect(notice).toHaveCount(0);
});

test("a binder card's printing and finish are corrected in the preview and undo restores the original @mobile", async ({
  page,
}) => {
  const authored = await fixture(page);
  const collectionId = await applyAuthoredNewCsv(page.request, "Printing correction", authored.csvEnglish);
  try {
    await page.goto(`/#collection/named/${collectionId}`);
    const explorer = visibleCollectionDetail(page);
    await expect(explorer.locator(".collection-card")).toHaveCount(1);
    await explorer.locator(".collection-card-image, .collection-card-placeholder").first().click();
    const preview = page.locator("dialog.card-view");
    await expect(preview).toBeVisible();
    await expect(preview.locator(".card-view-printing")).toContainText("Regular");
    const edit = preview.getByRole("button", { name: "Edit copy", exact: true });
    await edit.focus();
    await expect(edit).toBeFocused();
    await page.keyboard.press("Enter");
    const correction = page.getByRole("dialog", { name: "Edit card", exact: true });
    await expect(correction).toBeVisible();
    // Escape closes only Edit card and returns to its button.
    await correction.getByLabel("Quantity").focus();
    await page.keyboard.press("Escape");
    await expect(correction).toHaveCount(0);
    await expect(preview).toBeVisible();
    await expect(edit).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(correction).toBeVisible();
    // The picker lists only printings of this same Oracle card and stays open after a choice.
    const changePrinting = correction.locator(".collection-lot-correction-printing");
    await changePrinting.click();
    await expect(changePrinting).toHaveAttribute("aria-expanded", "true");
    await expect(changePrinting).toContainText("Close list");
    const chosenTile = correction
      .locator(".collection-lot-correction-grid")
      .getByRole("button", { name: /^Test Fixture Set #001/ });
    await chosenTile.click();
    await expect(chosenTile).toBeFocused();
    await expect(correction.locator(".collection-lot-correction-grid")).toBeVisible();
    await expect(changePrinting).toHaveAttribute("aria-expanded", "true");
    await correction.getByRole("group", { name: "Finish" }).getByRole("button", { name: "Foil" }).click();
    await correction.getByLabel("Quantity").fill("2");
    await correction.getByLabel("Condition").selectOption("good");
    const saved = page.waitForResponse(
      (response) => response.request().method() === "POST" && new URL(response.url()).pathname.endsWith("/correction"),
    );
    await correction.getByRole("button", { name: "Save", exact: true }).click();
    expect((await saved).status()).toBe(200);
    await expect(correction).toHaveCount(0);
    await expect(preview.getByRole("button", { name: "Edit copy", exact: true })).toBeFocused();
    // The open preview and the binder refresh to the corrected printing/finish.
    await expect(preview.locator(".card-view-printing")).toContainText("Foil");
    await expect(preview.locator(".card-view-printing")).toContainText("#001★");
    await expect(explorer.getByText("Foil · English · Good", { exact: false })).toBeVisible();
    const detail = await (await page.request.get(`/api/collection/named/collections/${collectionId}?limit=60`)).json();
    expect(detail.items).toHaveLength(1);
    expect(detail.items[0]).toMatchObject({
      printingId: authored.printingId,
      finish: "foil",
      quantity: 2,
      condition: "good",
    });
    const accessibility = await new AxeBuilder({ page }).include("dialog[open]").analyze();
    expect(
      accessibility.violations.filter((violation) => violation.impact === "critical" || violation.impact === "serious"),
    ).toEqual([]);

    const undone = await page.request.post(`/api/collection/named/collections/${collectionId}/undo`, {
      headers: await writeHeaders(page.request),
      data: { expectedActiveSnapshotId: detail.activeSnapshotId },
    });
    expect(undone.ok(), await undone.text()).toBeTruthy();
    const restored = await (
      await page.request.get(`/api/collection/named/collections/${collectionId}?limit=60`)
    ).json();
    expect(restored.items).toHaveLength(1);
    expect(restored.items[0]).toMatchObject({ printingId: authored.englishPrintingId, finish: "nonfoil" });
  } finally {
    await deleteAuthoredBinder(page.request, collectionId);
  }
});

test("a right-click moves 1 of 2 copies to another binder, and both keep the result after a reload", async ({
  page,
}) => {
  const authored = await fixture(page);
  const sourceId = await applyAuthoredNewCsv(page.request, "Move source", authored.csvTwo);
  const targetId = await applyAuthoredNewCsv(page.request, "Move target", authored.csvFive);
  try {
    await page.goto(`/#collection/named/${sourceId}`);
    const card = visibleCollectionDetail(page).locator(".collection-card");
    await expect(card.locator(".collection-quantity")).toHaveText("×2");
    await card.click({ button: "right" });
    await page.getByRole("menuitem", { name: "Move to binder…", exact: true }).click();
    const move = page.getByRole("dialog", { name: /^Move .+ to binder$/u });
    await move.getByRole("radio", { name: /Move target/u }).click();
    await expect(move.getByRole("radio", { name: /Move source/u })).toHaveCount(0);
    await expect(move.getByLabel("Quantity (1 to 2)")).toHaveValue("1");
    await move.getByRole("button", { name: "Move", exact: true }).click();
    await expect(page.getByText(/^Moved 1 .+ to Move target\.$/u)).toBeVisible();
    await expect(card.locator(".collection-quantity")).toHaveText("×1");
    await expect(card.locator(".browse-tile-image")).toBeFocused();

    await page.reload();
    await expect(card.locator(".collection-quantity")).toHaveText("×1");
    await page.goto(`/#collection/named/${targetId}`);
    // The moved copy has the same facts, so it joined the five already there.
    await expect(card).toHaveCount(1);
    await expect(card.locator(".collection-quantity")).toHaveText("×6");
  } finally {
    await deleteAuthoredBinder(page.request, sourceId);
    await deleteAuthoredBinder(page.request, targetId);
  }
});

test("a grouped binder shows one tile per card, opens one copy, returns to the copies box and removes one copy", async ({
  page,
}, testInfo) => {
  const authored = await fixture(page);
  const name = `Quick group ${testInfo.project.name} ${Date.now()}`;
  const collectionId = await applyAuthoredNewCsv(
    page.request,
    name,
    `scryfall_id,quantity,finish\n${authored.printingId},1,foil\n${authored.englishPrintingId},2,nonfoil\n`,
  );
  try {
    await page.goto(`/#collection/named/${collectionId}`);
    const explorer = visibleCollectionDetail(page);
    await expect(explorer.locator(".collection-card")).toHaveCount(2);

    await explorer.getByRole("button", { name: "Search options", exact: true }).click();
    const options = explorer.locator(".quick-options-panel");
    await expect(options).toBeVisible();
    await expect(options).toContainText("Show");
    await expect(options.getByRole("button", { name: "Every printing", exact: true })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    const grouped = page.waitForResponse((response) => {
      const url = new URL(response.url());
      return url.pathname.endsWith(`/named/collections/${collectionId}`) && url.searchParams.get("group") === "card";
    });
    await options.getByRole("button", { name: "One per card", exact: true }).click();
    await expect((await grouped).status()).toBe(200);
    await page.keyboard.press("Escape");
    await expect(options).toBeHidden();

    const tile = explorer.locator(".collection-card");
    await expect(tile).toHaveCount(1);
    await expect(tile.locator(".collection-quantity")).toHaveText("×3");
    await expect(tile).toContainText("2 versions");
    const tileImage = tile.locator(".browse-tile-image");
    await tileImage.click();

    const copies = page.locator("dialog.collection-copies-dialog");
    await expect(copies).toBeVisible();
    await expect(copies.locator("h2")).toContainText("Fixture Dawn");
    await expect(copies.locator(".sheet-subtitle")).toContainText("3 copies");
    const rows = copies.locator(".collection-copies-list .collection-card");
    await expect(rows).toHaveCount(2);
    const lotIds = await rows.evaluateAll((elements) => elements.map((element) => element.getAttribute("data-lot-id")));
    expect(lotIds).toHaveLength(2);
    expect(lotIds.every(Boolean)).toBe(true);

    const rowImage = rows.first().locator(".browse-tile-image");
    await rowImage.click();
    const cardView = page.locator("dialog.card-view");
    await expect(cardView).toBeVisible();
    await expect.poll(() => new URL(page.url()).hash).toContain(`/lot/${lotIds[0]}`);
    await expect(cardView.getByRole("button", { name: "Next card", exact: true })).toBeVisible();
    await cardView.getByRole("button", { name: "Next card", exact: true }).click();
    await expect.poll(() => new URL(page.url()).hash).toContain(`/lot/${lotIds[1]}`);
    await cardView.getByRole("button", { name: "Previous card", exact: true }).click();
    await expect.poll(() => new URL(page.url()).hash).toContain(`/lot/${lotIds[0]}`);

    await cardView.getByRole("button", { name: "Close card", exact: true }).click();
    await expect(cardView).toBeHidden();
    await expect(copies).toBeVisible();
    await expect(rowImage).toBeFocused();

    await page.keyboard.press("Escape");
    await expect(copies).toBeHidden();
    await expect(tileImage).toBeFocused();

    await tile.click({ button: "right" });
    await page.getByRole("menuitem", { name: "Remove from binder…", exact: true }).click();
    await expect(copies).toBeVisible();
    await expect(copies.locator("h2")).toHaveText("Which copy do you want to remove?");
    const removeRows = copies.locator(".collection-copies-list .collection-card");
    await expect(removeRows).toHaveCount(2);
    await removeRows.first().locator(".browse-tile-image").click();

    const transfer = page.locator("dialog.collection-retirement-dialog");
    await expect(transfer).toBeVisible();
    await expect(transfer.locator("h2")).toHaveText(`Remove from ${name}?`);
    const removed = page.waitForResponse(
      (response) => response.request().method() === "POST" && response.url().includes("/transfer"),
    );
    await transfer.getByRole("button", { name: "Remove", exact: true }).click();
    await expect((await removed).status()).toBe(200);
    await expect(copies).toBeHidden();
    await expect(transfer).toBeHidden();
    await expect(explorer.locator(".collection-card")).toHaveCount(1);
    await expect(explorer.locator(".collection-quantity")).toHaveText("×2");
  } finally {
    await deleteAuthoredBinder(page.request, collectionId);
  }
});

test("a card view adds 2 foil copies to a binder, updates Owned, and Undo takes them back", async ({ page }) => {
  const authored = await fixture(page);
  await ensureAuthoredPair(page, authored);
  const oracleId = "10000000-0000-4000-8000-000000000001";
  const binderId = await applyAuthoredNewCsv(page.request, "Card view binder", authored.csvEnglish);
  const binderExists = async (quantity: number) => {
    const detail = await (await page.request.get(`/api/collection/named/collections/${binderId}?limit=60`)).json();
    const added = detail.items.filter(
      (item: { printingId: string; finish: string }) =>
        item.printingId === authored.printingId && item.finish === "foil",
    );
    if (!quantity) expect(added).toEqual([]);
    else
      expect(added).toEqual([
        expect.objectContaining({
          printingId: authored.printingId,
          finish: "foil",
          language: "ja",
          condition: "near_mint",
          quantity,
        }),
      ]);
  };
  try {
    await page.goto(`/#cards/card/${oracleId}?printing=${authored.printingId}`);
    const view = page.locator("dialog.card-view");
    await expect(view.locator(".card-view-facts")).toBeVisible();
    await view.getByRole("group", { name: "Finish" }).getByRole("button", { name: "Foil" }).click();
    const owned = view.locator(".card-view-owned").filter({ hasText: /Owned [\d,]+/ });
    await expect(owned).toBeVisible();
    const ownedBefore = Number(((await owned.textContent())!.match(/Owned ([\d,]+)/) ?? [])[1]?.replaceAll(",", ""));
    const addButton = view.getByRole("button", { name: "Add to binder", exact: true });
    await expect(addButton).toBeEnabled();

    await addButton.click();
    const dialog = page.getByRole("dialog", { name: `Add ${authored.cardName}`, exact: true });
    await expect(dialog).toBeVisible();
    await expect(dialog.locator(".sheet-subtitle")).toHaveText("TST #001★ · Foil · Japanese");
    await expect(dialog.getByRole("radio", { name: /^Card view binder/ })).toBeVisible();
    // Arrows inside the dialog leave the card, and Escape closes only the dialog.
    const heading = await view.getByRole("heading").first().textContent();
    await dialog.getByLabel("Quantity").focus();
    await page.keyboard.press("ArrowRight");
    await expect(view.getByRole("heading").first()).toHaveText(heading!);
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(view).toBeVisible();
    await expect(addButton).toBeFocused();

    await addButton.click();
    await expect(dialog).toBeVisible();
    await dialog.getByRole("radio", { name: /^Card view binder/ }).click();
    await dialog.getByLabel("Quantity").fill("2");
    await dialog.getByRole("button", { name: "Add to binder", exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(view.getByRole("status").filter({ hasText: "Added 2 copies to “Card view binder”." })).toBeVisible();
    await expect(owned).toContainText(`Owned ${(ownedBefore + 2).toLocaleString("en-US")}`);
    await binderExists(2);

    await view.getByRole("button", { name: "Undo", exact: true }).click();
    await expect(view.getByRole("status").filter({ hasText: "Undone." })).toBeVisible();
    await expect(owned).toContainText(`Owned ${ownedBefore.toLocaleString("en-US")}`);
    await binderExists(0);

    await addButton.click();
    await expect(dialog).toBeVisible();
    await dialog.getByRole("radio", { name: /^Card view binder/ }).click();
    await dialog.getByLabel("Quantity").fill("2");
    await dialog.getByRole("button", { name: "Add to binder", exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(owned).toContainText(`Owned ${(ownedBefore + 2).toLocaleString("en-US")}`);
    await page.goto(`/#collection/named/${binderId}`);
    const explorer = visibleCollectionDetail(page);
    const added = explorer.locator(".collection-card").filter({ hasText: "#001★" });
    await expect(added).toHaveCount(1);
    await expect(added).toContainText("Foil");
    await expect(added).toContainText("Japanese");
    await expect(added).toContainText("Near mint");
    await expect(added.locator(".collection-quantity")).toHaveText("×2");
    await binderExists(2);
  } finally {
    await deleteAuthoredBinder(page.request, binderId);
  }
});

test("a Cards tile adds its shown printing to a binder and Undo on the list takes it back", async ({ page }) => {
  await fixture(page);
  const headers = await writeHeaders(page.request);
  const binderName = `Tile add ${Date.now().toString(36)}`;
  const created = await page.request.post("/api/collection/named/collections", {
    headers,
    data: { displayName: binderName },
  });
  expect(created.ok(), await created.text()).toBe(true);
  const { collectionId } = (await created.json()) as { collectionId: string };
  const binderQuantity = async () => {
    const detail = await (await page.request.get(`/api/collection/named/collections/${collectionId}?limit=60`)).json();
    return detail.totalQuantity as number;
  };
  try {
    await page.goto("/#cards");
    const search = page.getByRole("searchbox", { name: "Card name" });
    await search.fill("Fixture Dawn");
    await search.press("Enter");
    const tile = page.locator(".card-directory-option").filter({ hasText: "Fixture Dawn" }).first();
    await expect(tile).toBeVisible();
    await tile.locator(".add-to-deck-trigger").click();
    const menu = page.getByRole("menu", { name: /^Add / });
    await expect(menu).toBeVisible();
    await expect(menu.locator('[role="menuitem"]')).toHaveText([
      "Add to new deck…",
      "Add to existing deck…",
      "Add to binder…",
      "Add to wishlist…",
    ]);
    await menu.getByRole("menuitem", { name: "Add to binder…" }).click();
    const dialog = page.locator("dialog.add-to-binder-dialog");
    await expect(dialog).toBeVisible();
    await dialog.locator('[role="radio"]').filter({ hasText: binderName }).click();
    await dialog.getByRole("button", { name: "Add to binder", exact: true }).click();
    await expect(dialog).toBeHidden();
    const notice = page.locator(".deck-undo-toast.deck-action-notice");
    await expect(notice).toBeVisible();
    await expect(notice).toContainText(`Added 1 copy to “${binderName}”.`);
    expect(await binderQuantity()).toBe(1);

    await notice.getByRole("button", { name: "Undo", exact: true }).click();
    await expect(notice).toContainText("Undone.");
    await expect.poll(binderQuantity).toBe(0);
    await notice.getByRole("button", { name: "Dismiss", exact: true }).click();
    await expect(notice).toBeHidden();
  } finally {
    await deleteAuthoredBinder(page.request, collectionId);
  }
});

async function create(page: Page, name: string) {
  await page.getByRole("button", { name: "New wishlist" }).click();
  const dialog = page.getByRole("dialog", { name: "New wishlist" });
  await dialog.getByLabel("Name", { exact: true }).fill(name);
  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { level: 1, name })).toBeVisible();
}

async function add(page: Page, name: string) {
  const search = page.getByRole("searchbox", { name: "Search cards to add" });
  await search.fill(name);
  await page
    .getByRole("listbox", { name: "Card search results" })
    .or(page.getByLabel("Card search results"))
    .getByRole("button", { name: new RegExp(name) })
    .first()
    .click();
  await expect(row(page, name)).toBeVisible();
  await expect(search).toBeFocused();
}

const row = (page: Page, name: string) => page.locator(".wishlist-page .deck-entry-row").filter({ hasText: name });
const listView = (page: Page) => page.getByRole("button", { name: "List", exact: true }).click();

test("Got it adds the card to a binder and removes the wishlist entry", async ({ page }) => {
  const authored = await fixture(page);
  const headers = await writeHeaders(page.request);
  const binderName = `Got it ${Date.now().toString(36)}`;
  const created = await page.request.post("/api/collection/named/collections", {
    headers,
    data: { displayName: binderName },
  });
  expect(created.ok(), await created.text()).toBe(true);
  const { collectionId } = (await created.json()) as { collectionId: string };

  await page.goto("/#wishlist");
  await create(page, "Wanted");
  await add(page, authored.cardName);
  await listView(page);
  await page.getByRole("button", { name: `Got it: ${authored.cardName}` }).click();
  const picker = page.getByRole("dialog", { name: "Which printing did you get?" });
  await picker.getByRole("button", { name: "Choose TST 002a Regular" }).click();
  const dialog = page.getByRole("dialog", { name: `Got ${authored.cardName}` });
  await expect(dialog).toBeVisible();
  await dialog.locator('[role="radio"]').filter({ hasText: binderName }).click();
  await dialog.getByRole("button", { name: "Add to binder" }).click();
  await expect(dialog).toBeHidden();
  await expect(row(page, authored.cardName)).toHaveCount(0);
  await expect(
    page.getByRole("alert").filter({ hasText: `Added 1 ${authored.cardName} to ${binderName}.` }),
  ).toBeVisible();

  const detail = await (await page.request.get(`/api/collection/named/collections/${collectionId}?limit=60`)).json();
  expect(detail.totalQuantity).toBe(1);
  expect(detail.items[0]).toMatchObject({ cardName: authored.cardName, quantity: 1 });

  const removed = await page.request.post(`/api/collection/named/collections/${collectionId}/delete`, {
    headers,
    data: {
      expectedDisplayName: binderName,
      expectedActiveSnapshotId: detail.activeSnapshotId,
      expectedRelocatedCopies: 0,
    },
  });
  expect(removed.ok(), await removed.text()).toBe(true);

  const { wishlists, catalogReview } = await (await page.request.get("/api/wishlists")).json();
  const wishlist = wishlists.find((entry: { name: string }) => entry.name === "Wanted");
  expect(wishlist).toBeDefined();
  const deleted = await page.request.delete(`/api/wishlists/${wishlist.wishlistId}`, {
    headers,
    data: { expectedRevision: wishlist.revision, expectedCatalogReview: catalogReview },
  });
  expect(deleted.ok(), await deleted.text()).toBe(true);
});

test("selecting cards moves them with Undo, then Select all removes the binder with Undo (#2119)", async ({ page }) => {
  const authored = await fixture(page);
  const headers = await writeHeaders(page.request);
  const stamp = Date.now().toString(36);
  const sourceId = await applyAuthoredNewCsv(
    page.request,
    `Bulk source ${stamp}`,
    `scryfall_id,quantity,finish,purchase_price,purchase_currency\n` +
      `${authored.printingId},1,foil,4.00,USD\n` +
      `${authored.englishPrintingId},1,nonfoil,2.50,USD\n` +
      `20000000-0000-4000-8000-000000000003,1,nonfoil,1.25,USD\n`,
  );
  const targetName = `Bulk target ${stamp}`;
  const createdTarget = await page.request.post("/api/collection/named/collections", {
    headers,
    data: { displayName: targetName },
  });
  expect(createdTarget.ok(), await createdTarget.text()).toBe(true);
  const { collectionId: targetId } = (await createdTarget.json()) as { collectionId: string };
  const totals = async (collectionId: string) =>
    (await (await page.request.get(`/api/collection/named/collections/${collectionId}?limit=60`)).json())
      .totalQuantity as number;
  const bulkResponse = () =>
    page.waitForResponse((response) => response.request().method() === "POST" && response.url().includes("/lots/bulk"));
  try {
    await page.goto(`/#collection/named/${sourceId}`);
    const explorer = visibleCollectionDetail(page);
    await expect(explorer.locator(".collection-card")).toHaveCount(3);
    const select = explorer.getByRole("button", { name: "Select", exact: true });
    await select.click();
    await expect(select).toHaveAttribute("aria-pressed", "true");
    const bar = explorer.getByRole("region", { name: "Selection actions" });
    await expect(bar.getByRole("status")).toHaveText("0 cards selected");
    const boxes = explorer.locator('input.build-select-box[aria-label^="Select "]');
    await expect(boxes).toHaveCount(3);
    for (let index = 0; index < 3; index += 1) await boxes.nth(index).click();
    await expect(bar.getByRole("status")).toHaveText("3 cards selected");

    await bar.getByRole("button", { name: "Move to…", exact: true }).click();
    const move = page.getByRole("dialog", { name: "Move 3 cards", exact: true });
    await expect(move).toBeVisible();
    await move.locator('[role="radio"]').filter({ hasText: targetName }).click();
    const moved = bulkResponse();
    await move.getByRole("button", { name: "Move", exact: true }).click();
    expect((await moved).status()).toBe(200);
    const toast = page.locator(".collection-undo-toast");
    await expect(toast).toContainText(`Moved 3 cards to ${targetName}`);
    await expect(explorer.locator(".collection-card")).toHaveCount(0);
    expect(await totals(sourceId)).toBe(0);
    expect(await totals(targetId)).toBe(3);
    const targetDetail = await (
      await page.request.get(`/api/collection/named/collections/${targetId}?limit=60`)
    ).json();
    expect(targetDetail.items).toHaveLength(3);
    expect(targetDetail.items.map((entry: { finish: string }) => entry.finish).sort()).toEqual([
      "foil",
      "nonfoil",
      "nonfoil",
    ]);
    expect(
      targetDetail.items.map((entry: { purchasePriceAmount: string }) => Number(entry.purchasePriceAmount)).sort(),
    ).toEqual([1.25, 2.5, 4]);

    await toast.getByRole("button", { name: "Undo", exact: true }).click();
    await expect(toast).toContainText("Undone.");
    await expect(explorer.locator(".collection-card")).toHaveCount(3);
    expect(await totals(sourceId)).toBe(3);
    expect(await totals(targetId)).toBe(0);

    await expect(bar.getByRole("status")).toHaveText("0 cards selected");
    await bar.getByRole("button", { name: "Select all", exact: true }).click();
    await expect(bar.getByRole("status")).toHaveText("3 cards selected");
    await bar.getByRole("button", { name: "Remove…", exact: true }).click();
    const remove = page.getByRole("dialog", { name: "Remove 3 cards?", exact: true });
    await expect(remove).toContainText("They leave this binder. You can undo this right after.");
    const removed = bulkResponse();
    await remove.getByRole("button", { name: "Remove", exact: true }).click();
    expect((await removed).status()).toBe(200);
    await expect(explorer.locator(".collection-card")).toHaveCount(0);
    expect(await totals(sourceId)).toBe(0);
    await expect(toast).toContainText("Removed 3 cards");
    await toast.getByRole("button", { name: "Undo", exact: true }).click();
    await expect(toast).toContainText("Undone.");
    await expect(explorer.locator(".collection-card")).toHaveCount(3);
    expect(await totals(sourceId)).toBe(3);
  } finally {
    await deleteAuthoredBinder(page.request, sourceId);
    await deleteAuthoredBinder(page.request, targetId);
  }
});
