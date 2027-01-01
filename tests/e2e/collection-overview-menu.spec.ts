import { mkdir, readFile } from "node:fs/promises";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import {
  chooseNewCollectionDestination,
  collectionCsvFileInput,
  collectionImportPanel,
  collectionOptionsAction,
  collectionOptionsMenu,
  collectionOptionsTrigger,
  expectCollectionImportStillOpen,
  expectCollectionImportSucceeded,
  openCollectionOptions,
  revealCollectionImport,
  stageCollectionFile,
  startCollectionImport,
} from "./collection-import-helpers.js";

const overviewPath = "/api/collection/named/collections";
const physicalPath = "/api/physical/locations";
const exportPath = "/api/collection/named/collections/export.csv";
const alphaId = "11111111-1111-4111-8111-111111111111";
const bravoId = "22222222-2222-4222-8222-222222222222";
const manualId = "33333333-3333-4333-8333-333333333333";
const proposedCollectionId = "44444444-4444-4444-8444-444444444444";
const printingId = "20000000-0000-4000-8000-000000000001";
// A light cover makes the dots' contrast against art explicit.
const lightArt =
  "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='488' height='680'%3E%3Crect width='488' height='680' fill='%23f4e3b2'/%3E%3C/svg%3E";

const catalogReview = {
  version: 1,
  storeId: "authored-store",
  generationId: "authored-generation",
  dependencySetId: "a".repeat(64),
  activationSequence: "1",
  referenceEpoch: "1",
  gateRevision: "1",
  sourceSnapshotId: "authored-source",
};

const overview = {
  state: "available",
  collections: [
    {
      collectionId: alphaId,
      displayName: "Alpha",
      accentColor: null,
      coverImage: null,
      kind: "import",
      activeSnapshotId: "snapshot-alpha",
      totalLots: 2,
      totalQuantity: 5,
      currentValue: {
        state: "known",
        amount: "12.34",
        currency: "USD",
        pricedLots: 2,
        pricedQuantity: 3,
      },
    },
    {
      collectionId: bravoId,
      displayName: "Bravo",
      accentColor: null,
      coverImage: null,
      kind: "import",
      activeSnapshotId: "snapshot-bravo",
      totalLots: 1,
      totalQuantity: 2,
      currentValue: { state: "unknown", reason: "no-price", pricedLots: 0, pricedQuantity: 0 },
    },
    {
      collectionId: manualId,
      displayName: "Manual",
      accentColor: null,
      coverImage: null,
      kind: "manual",
      activeSnapshotId: null,
      totalLots: 0,
      totalQuantity: 0,
      currentValue: { state: "unknown", reason: "no-price", pricedLots: 0, pricedQuantity: 0 },
    },
  ],
};

function collectionsRegion(page: Page) {
  return page.getByRole("region", { name: "Collections", exact: true });
}

async function mockOverview(page: Page, collections = overview.collections) {
  await page.route(
    (url) => url.pathname === overviewPath,
    (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ...overview, collections }),
      }),
  );
  await page.route(
    (url) => url.pathname === physicalPath,
    (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ state: "unavailable", reason: "catalog-reader-required" }),
      }),
  );
}

function cleanImportPreview() {
  return {
    format: "manabox-collection-csv",
    adapterVersion: "manabox-collection-v1",
    sourceContentSha256: "b".repeat(64),
    contentSha256: "c".repeat(64),
    sourceBytes: 48,
    state: "ready",
    headers: ["Scryfall ID", "Quantity", "Finish"],
    summary: {
      sourceRows: 1,
      parsedQuantity: 1,
      matchedRows: 1,
      matchedQuantity: 1,
      ambiguousRows: 0,
      unresolvedRows: 0,
      invalidRows: 0,
      reviewQuantity: 0,
    },
    issues: [],
    issueCount: 0,
    hasErrors: false,
    hasWarnings: false,
    reviewRows: [],
    reviewRowCount: 0,
    expectedActiveSnapshotId: null,
    expectedCatalogReview: catalogReview,
  };
}

async function mockNamedImport(page: Page, applyStatus: 200 | 500) {
  let importedName = "";
  await page.route(
    (url) => url.pathname === "/api/collection/named/import/preview",
    async (route) => {
      const body = route.request().postDataJSON() as {
        destination?: { kind?: string; name?: string };
      };
      if (body.destination?.kind !== "new") {
        await route.fulfill({
          status: 400,
          contentType: "application/json",
          body: JSON.stringify({ error: "Authored mock accepts only a new collection." }),
        });
        return;
      }
      importedName = body.destination.name ?? "Menu import";
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          state: "ready",
          destination: {
            kind: "new",
            proposedCollectionId,
            name: importedName,
          },
          destinationReviewFingerprint: "authored-review-fingerprint",
          expectedActiveSnapshotId: null,
          mode: "import-replace",
          preview: cleanImportPreview(),
          expectedCatalogReview: catalogReview,
        }),
      });
    },
  );
  await page.route(
    (url) => url.pathname === "/api/collection/named/import/apply",
    async (route) => {
      if (applyStatus !== 200) {
        await route.fulfill({
          status: applyStatus,
          contentType: "application/json",
          body: JSON.stringify({ error: "The import could not be saved." }),
        });
        return;
      }
      // A successful apply changes the overview read, just as the real writer does.
      await mockOverview(page, [
        ...overview.collections,
        {
          ...overview.collections[0]!,
          collectionId: proposedCollectionId,
          displayName: importedName,
          totalLots: 1,
          totalQuantity: 1,
        },
      ]);
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          state: "applied",
          destinationKind: "new",
          collectionId: proposedCollectionId,
          rows: 1,
          quantity: 1,
        }),
      });
    },
  );
}

async function openExportDialog(page: Page) {
  await openCollectionOptions(page);
  await collectionOptionsAction(page, "Export all collections").click();
  const dialog = page.getByRole("dialog", { name: "Export all collections", exact: true });
  await expect(dialog).toBeVisible();
  return dialog;
}

async function openSettingsDialog(page: Page) {
  await openCollectionOptions(page);
  await collectionOptionsAction(page, "Settings").click();
  const dialog = page.getByRole("dialog", { name: "Collection display", exact: true });
  await expect(dialog).toBeVisible();
  return dialog;
}

async function prepareNamedImport(page: Page, name: string) {
  await stageCollectionFile(page, "menu-import.csv", `scryfall_id,quantity,finish\n${printingId},1,foil\n`);
  const input = await chooseNewCollectionDestination(page);
  await input.fill(name);
}

test("collection options stay compact, keyboard dismissible, and contained at 320px @mobile", async ({
  page,
}, testInfo) => {
  await mockOverview(page);
  await page.goto("/#collection");
  await expect(collectionsRegion(page)).toBeVisible();
  const anchor = collectionOptionsTrigger(page);
  await expect(anchor).toBeVisible();
  await expect(anchor).toHaveAccessibleName("Collection options");
  await expect(anchor).toHaveAttribute("aria-expanded", "false");

  await anchor.click();
  const menu = collectionOptionsMenu(page);
  await expect(menu).toBeVisible();
  await expect(anchor).toHaveAttribute("aria-expanded", "true");
  await expect(menu.getByRole("button", { name: "Import", exact: true })).toBeFocused();
  // Tabbing past the last action wraps inside the dialog instead of dropping to <body>.
  await menu.getByRole("button", { name: "Settings", exact: true }).focus();
  await page.keyboard.press("Tab");
  await expect(menu.getByRole("button", { name: "Import", exact: true })).toBeFocused();
  expect(await page.evaluate(() => document.activeElement !== document.body)).toBe(true);

  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await expect(anchor).toHaveAttribute("aria-expanded", "false");
  await expect(anchor).toBeFocused();

  await page.setViewportSize({ width: 320, height: 640 });
  await anchor.click();
  await expect(menu).toBeVisible();
  const bounds = await menu.boundingBox();
  expect(bounds).not.toBeNull();
  expect(bounds!.x).toBeGreaterThanOrEqual(0);
  expect(bounds!.y).toBeGreaterThanOrEqual(0);
  expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(321);
  expect(bounds!.y + bounds!.height).toBeLessThanOrEqual(641);
  const dimensions = await page.evaluate(() => ({
    viewport: document.documentElement.clientWidth,
    scrollWidth: document.documentElement.scrollWidth,
  }));
  expect(dimensions.scrollWidth).toBeLessThanOrEqual(dimensions.viewport);
  await page.screenshot({ path: testInfo.outputPath("collection-options-320.png") });

  await page.locator(".collection-overview").click({ position: { x: 5, y: 5 } });
  await expect(menu).toHaveCount(0);
  await expect(anchor).toHaveAttribute("aria-expanded", "false");
});

test("import success flows through the nested options action with helper focus proof", async ({ page }) => {
  await mockOverview(page);
  await mockNamedImport(page, 200);
  await page.goto("/#collection");
  await expect(collectionsRegion(page)).toBeVisible();

  await prepareNamedImport(page, "Menu import");
  await startCollectionImport(page);
  await expectCollectionImportSucceeded(page, "now active in Menu import.");
  await expect(collectionOptionsMenu(page)).toHaveCount(0);
});

test("import failure keeps the staged panel open through the nested action", async ({ page }) => {
  await mockOverview(page);
  await mockNamedImport(page, 500);
  await page.goto("/#collection");
  await expect(collectionsRegion(page)).toBeVisible();

  await prepareNamedImport(page, "Menu failure");
  await startCollectionImport(page);
  const panel = await expectCollectionImportStillOpen(page);
  await expect(panel.getByRole("alert")).toContainText("The import could not be saved.");
  // The failed check closes its progress dialog back onto the chooser's + control.
  await expect(panel.getByRole("button", { name: "New binder", exact: true })).toBeFocused();
  expect(await page.evaluate(() => document.activeElement !== document.body)).toBe(true);
  await expect(collectionOptionsTrigger(page)).toHaveAttribute("aria-busy", "false");
});

test("cancelling the OS file picker keeps the import sheet and draft", async ({ page }) => {
  await mockOverview(page);
  await page.goto("/#collection");
  await expect(collectionsRegion(page)).toBeVisible();
  const panel = await revealCollectionImport(page);
  await panel.getByRole("radio", { name: "CSV file", exact: true }).check();
  const draft = "Scryfall ID,Quantity,Finish\n";
  const textarea = panel.getByLabel("Import CSV", { exact: true });
  await textarea.fill(draft);

  const input = collectionCsvFileInput(page);
  const chooser = page.waitForEvent("filechooser");
  await panel.locator("label.collection-import-file-control").click();
  await chooser;
  // Playwright cannot dismiss the OS chooser, so fire the bubbling cancel
  // Chrome dispatches on the file input when the picker is dismissed.
  await input.evaluate((element) => element.dispatchEvent(new Event("cancel", { bubbles: true, cancelable: true })));

  await expect(panel).toBeVisible();
  await expect(panel.getByRole("heading", { name: "Import", exact: true })).toBeVisible();
  await expect(textarea).toHaveValue(draft);

  // Choosing a file still replaces the draft.
  await input.setInputFiles({
    name: "kept.csv",
    mimeType: "text/csv",
    buffer: Buffer.from(`Scryfall ID,Quantity,Finish\n${printingId},1,foil\n`),
  });
  await expect(panel.locator(".collection-import-source-summary")).toContainText("kept.csv");

  // Escape still dismisses the whole sheet.
  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);
});

test("a dropped CSV opens the import sheet with the file loaded and writes nothing", async ({ page }) => {
  await mockOverview(page);
  let applyRequests = 0;
  page.on("request", (request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname === "/api/collection/named/import/apply") {
      applyRequests += 1;
    }
  });
  await page.goto("/#collection");
  await expect(collectionsRegion(page)).toBeVisible();
  const dragAllowed = await page.locator("section.collection-overview").evaluate((section) => {
    const transfer = new DataTransfer();
    transfer.items.add(new File(["Scryfall ID,Quantity,Finish\n"], "dropped.csv", { type: "text/csv" }));
    return section.dispatchEvent(
      new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer: transfer }),
    );
  });
  expect(dragAllowed, "a file dragover is prevented with the sheet closed").toBe(false);

  await page.locator("section.collection-overview").evaluate((section) => {
    const transfer = new DataTransfer();
    transfer.items.add(
      new File(["Scryfall ID,Quantity,Finish\n20000000-0000-4000-8000-000000000001,1,foil\n"], "dropped.csv", {
        type: "text/csv",
      }),
    );
    section.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: transfer }));
  });

  const panel = collectionImportPanel(page);
  await expect(panel).toBeVisible();
  await expect(panel.locator(".collection-import-source-summary")).toContainText("dropped.csv");
  await expect(panel.getByLabel("Import CSV", { exact: true })).toHaveValue(/Scryfall ID,Quantity,Finish/);
  await expect(panel.getByRole("heading", { name: "Import", exact: true })).toBeVisible();
  await expect(panel.getByRole("button", { name: "Review import", exact: true })).toBeEnabled();
  // The drop only stages the file; the chooser and any write wait for Review import/Import.
  await expect(panel.getByRole("heading", { name: "Choose a binder", exact: true })).toHaveCount(0);
  expect(applyRequests).toBe(0);
});

test("an oversized CSV dropped with the sheet closed opens it with the size error", async ({ page }) => {
  await mockOverview(page);
  await page.goto("/#collection");
  await expect(collectionsRegion(page)).toBeVisible();

  await page.locator("section.collection-overview").evaluate((section) => {
    const transfer = new DataTransfer();
    transfer.items.add(new File([new Uint8Array(25 * 1024 * 1024 + 1)], "huge.csv", { type: "text/csv" }));
    section.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: transfer }));
  });

  const panel = collectionImportPanel(page);
  await expect(panel).toBeVisible();
  await expect(panel.getByRole("alert")).toContainText("Choose a file no larger than 25 MiB.");
});

test("a dropped TXT opens the import sheet with the text loaded", async ({ page }) => {
  await mockOverview(page);
  await page.goto("/#collection");
  await expect(collectionsRegion(page)).toBeVisible();

  await page.locator("section.collection-overview").evaluate((section) => {
    const transfer = new DataTransfer();
    transfer.items.add(new File(["not a collection"], "notes.txt", { type: "text/plain" }));
    section.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: transfer }));
  });

  const panel = collectionImportPanel(page);
  await expect(panel).toBeVisible();
  await expect(panel.locator(".collection-import-source-summary")).toContainText("notes.txt");
  await expect(panel.getByRole("radio", { name: "Text", exact: true })).toBeChecked();
  await expect(panel.getByLabel("Import text", { exact: true })).toHaveValue("not a collection");
  await expect(page.locator(".collection-options__notice")).toHaveCount(0);
});

test("a dropped PNG is refused with a message", async ({ page }) => {
  await mockOverview(page);
  await page.goto("/#collection");
  await expect(collectionsRegion(page)).toBeVisible();

  await page.locator("section.collection-overview").evaluate((section) => {
    const transfer = new DataTransfer();
    transfer.items.add(new File(["not a collection"], "notes.png", { type: "image/png" }));
    section.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: transfer }));
  });

  await expect(
    page.locator(".collection-options__notice").filter({ hasText: "Drop a TXT or CSV file to import a collection." }),
  ).toBeVisible();
  await expect(collectionImportPanel(page)).toHaveCount(0);
});

test("a CSV dropped on the open import sheet stages it without closing", async ({ page }) => {
  await mockOverview(page);
  await page.goto("/#collection");
  const panel = await revealCollectionImport(page);
  await panel.getByRole("radio", { name: "CSV file", exact: true }).check();
  const dragAllowed = await panel.locator('textarea[aria-label="Import CSV"]').evaluate((textarea) => {
    const transfer = new DataTransfer();
    transfer.items.add(new File(["Scryfall ID,Quantity,Finish\n"], "open-drop.csv", { type: "text/csv" }));
    return textarea.dispatchEvent(
      new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer: transfer }),
    );
  });
  expect(dragAllowed, "a file dragover is prevented with the sheet open").toBe(false);

  const defaultAllowed = await panel.locator('textarea[aria-label="Import CSV"]').evaluate((textarea) => {
    const transfer = new DataTransfer();
    transfer.items.add(
      new File(["Scryfall ID,Quantity,Finish\n20000000-0000-4000-8000-000000000001,1,foil\n"], "open-drop.csv", {
        type: "text/csv",
      }),
    );
    return textarea.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: transfer }));
  });

  expect(defaultAllowed, "a file drop is prevented").toBe(false);
  await expect(panel).toBeVisible();
  await expect(panel.locator(".collection-import-source-summary")).toContainText("open-drop.csv");
  await expect(panel.getByLabel("Import CSV", { exact: true })).toHaveValue(/Scryfall ID,Quantity,Finish/);
  await expect(page.locator(".collection-options__notice")).toHaveCount(0);
});

test("a TXT dropped on the open import sheet stages its text without closing", async ({ page }) => {
  await mockOverview(page);
  await page.goto("/#collection");
  const panel = await revealCollectionImport(page);
  await panel.getByRole("radio", { name: "CSV file", exact: true }).check();
  const defaultAllowed = await panel.locator('textarea[aria-label="Import CSV"]').evaluate((textarea) => {
    const transfer = new DataTransfer();
    transfer.items.add(new File(["not a collection"], "notes.txt", { type: "text/plain" }));
    return textarea.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: transfer }));
  });

  expect(defaultAllowed, "a file drop is prevented").toBe(false);
  await expect(panel).toBeVisible();
  await expect(panel.getByRole("heading", { name: "Import", exact: true })).toBeVisible();
  await expect(panel.getByRole("radio", { name: "Text", exact: true })).toBeChecked();
  await expect(panel.getByLabel("Import text", { exact: true })).toHaveValue("not a collection");
  await expect(panel.locator(".collection-import-source-summary")).toContainText("notes.txt");
  await expect(panel.getByRole("alert")).toHaveCount(0);
  await expect(page.locator(".collection-options__notice")).toHaveCount(0);
});

test("a PNG dropped on the open import sheet is refused inside it", async ({ page }) => {
  await mockOverview(page);
  await page.goto("/#collection");
  const panel = await revealCollectionImport(page);
  await panel.getByRole("radio", { name: "CSV file", exact: true }).check();
  const defaultAllowed = await panel.locator('textarea[aria-label="Import CSV"]').evaluate((textarea) => {
    const transfer = new DataTransfer();
    transfer.items.add(new File(["not a collection"], "notes.png", { type: "image/png" }));
    return textarea.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: transfer }));
  });

  expect(defaultAllowed, "a file drop is prevented").toBe(false);
  await expect(panel).toBeVisible();
  await expect(panel.getByRole("heading", { name: "Import", exact: true })).toBeVisible();
  await expect(panel.getByRole("alert")).toContainText("Drop a TXT or CSV file to import a collection.");
  await expect(page.locator(".collection-options__notice")).toHaveCount(0);
});

test("a refused drop notice does not survive closing and reopening the sheet", async ({ page }) => {
  await mockOverview(page);
  await page.goto("/#collection");
  let panel = await revealCollectionImport(page);
  await panel.getByRole("radio", { name: "CSV file", exact: true }).check();
  await panel.locator('textarea[aria-label="Import CSV"]').evaluate((textarea) => {
    const transfer = new DataTransfer();
    transfer.items.add(new File(["not a collection"], "notes.png", { type: "image/png" }));
    textarea.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: transfer }));
  });
  await expect(panel.getByRole("alert")).toContainText("Drop a TXT or CSV file to import a collection.");

  await page.keyboard.press("Escape");
  await expect(collectionImportPanel(page)).toHaveCount(0);
  panel = await revealCollectionImport(page);
  await expect(panel).toBeVisible();
  await expect(panel.getByRole("alert")).toHaveCount(0);
});

test("export all collections requires confirmation and downloads the exact bytes", async ({ page }) => {
  await mockOverview(page);
  let exportRequests = 0;
  const csv =
    "Binder Name,Binder Type,Name,Set code,Set name,Collector number,Foil,Rarity,Quantity,ManaBox ID,Scryfall ID,Purchase price,Misprint,Altered,Signed,Condition,Language,Proxy,Purchase price currency,Added\r\nAlpha,binder,Fixture Card,TST,Test Set,001,normal,common,1,mb-1,scryfall-1,0.00,false,false,false,Near Mint,en,false,USD,2026-01-01T00:00:00.000Z\r\n";
  await page.route(
    (url) => url.pathname === exportPath,
    async (route) => {
      exportRequests += 1;
      await route.fulfill({
        status: 200,
        headers: {
          "content-type": "text/csv; charset=utf-8",
          "content-disposition": 'attachment; filename="mtg-collections-2026-10-21.csv"',
          "x-mtg-tool-export-rows": "1",
          "x-mtg-tool-export-quantity": "1",
          "x-mtg-tool-export-collections": "1",
          "x-mtg-tool-export-empty-collections-omitted": "2",
        },
        body: csv,
      });
    },
  );
  await page.goto("/#collection");
  await expect(collectionsRegion(page)).toBeVisible();

  const dialog = await openExportDialog(page);
  await expect(dialog).toContainText(
    "One CSV file with every card in your binders. Importing it later puts all the cards into one binder.",
  );
  expect(exportRequests, "opening the confirmation performs no read").toBe(0);

  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await page.waitForTimeout(150);
  expect(exportRequests, "Cancel never starts a download").toBe(0);

  const reopened = await openExportDialog(page);
  const downloadPromise = page.waitForEvent("download");
  await reopened.getByRole("button", { name: "Export CSV", exact: true }).click();
  const download = await downloadPromise;
  const path = await download.path();
  expect(path).not.toBeNull();
  expect(await readFile(path!)).toEqual(Buffer.from(csv));
  await expect(reopened).toHaveCount(0);
  const exportToast = page.locator(".deck-message");
  await expect(exportToast).toHaveAttribute("role", "status");
  await expect(exportToast).toContainText("Downloaded 1 row from 1 binder.");
  await expect(exportToast).toContainText("2 empty binders were left out.");
  await expect(exportToast).toHaveCount(0, { timeout: 8_000 });
  expect(exportRequests).toBe(1);
  await expect(collectionOptionsTrigger(page)).toBeFocused();
});

test("export refuses server and unsafe responses, then retries without a partial download", async ({ page }) => {
  await mockOverview(page);
  const serverError =
    "This archive cannot be exported as one all-collections CSV because a non-empty collection has legacy, partial or unsupported Signed/Proxy metadata.";
  const csv = "Location,Name,Proxy\r\nAlpha,Fixture Card,unknown\r\n";
  let mode: "error" | "wrong-type" | "unsafe-name" | "success" = "error";
  const requestedFormats: Array<string | null> = [];
  let downloads = 0;
  page.on("download", () => {
    downloads += 1;
  });
  await page.route(
    (url) => url.pathname === exportPath,
    async (route) => {
      const format = new URL(route.request().url()).searchParams.get("format");
      requestedFormats.push(format);
      if (mode === "error" || (mode === "success" && format === null)) {
        await route.fulfill({
          status: 409,
          contentType: "application/json",
          body: JSON.stringify({ error: serverError, code: "collection-export-unavailable" }),
        });
        return;
      }
      if (mode === "wrong-type") {
        await route.fulfill({
          status: 200,
          headers: {
            "content-type": "application/json",
            "content-disposition": 'attachment; filename="mtg-collections-2026-10-21.csv"',
          },
          body: "{}",
        });
        return;
      }
      if (mode === "unsafe-name") {
        await route.fulfill({
          status: 200,
          headers: {
            "content-type": "text/csv; charset=utf-8",
            "content-disposition": 'attachment; filename="../escape.csv"',
          },
          body: csv,
        });
        return;
      }
      await route.fulfill({
        status: 200,
        headers: {
          "content-type": "text/csv; charset=utf-8",
          "content-disposition": 'attachment; filename="mtg-collections-2026-10-21.csv"',
          "x-mtg-tool-export-rows": "1",
          "x-mtg-tool-export-collections": "1",
        },
        body: csv,
      });
    },
  );
  await page.goto("/#collection");
  await expect(collectionsRegion(page)).toBeVisible();

  const dialog = await openExportDialog(page);
  const confirm = dialog.getByRole("button", { name: "Export CSV", exact: true });
  await confirm.click();
  await expect(dialog.getByRole("alert")).toHaveText(serverError);
  await expect(confirm).toBeEnabled();
  expect(downloads, "a 409 never becomes a partial file").toBe(0);

  mode = "wrong-type";
  await confirm.click();
  await expect(dialog.getByRole("alert")).toHaveText("The local service did not return a CSV file.");
  await expect(confirm).toBeEnabled();
  expect(downloads).toBe(0);

  mode = "unsafe-name";
  await confirm.click();
  await expect(dialog.getByRole("alert")).toHaveText("The local service did not return a safe CSV download.");
  await expect(confirm).toBeEnabled();
  expect(downloads).toBe(0);

  mode = "success";
  const downloadPromise = page.waitForEvent("download");
  await confirm.click();
  const download = await downloadPromise;
  const path = await download.path();
  expect(path).not.toBeNull();
  expect(await readFile(path!)).toEqual(Buffer.from(csv));
  expect(requestedFormats).toEqual([
    null,
    "generic-all-collections-csv",
    null,
    null,
    null,
    "generic-all-collections-csv",
  ]);
  expect(downloads).toBe(1);
});

test("export reads once for a double click and never downloads after closing the dialog", async ({ page }) => {
  await mockOverview(page);
  let requests = 0;
  let downloads = 0;
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => (release = resolve));
  page.on("download", () => {
    downloads += 1;
  });
  await page.route(
    (url) => url.pathname === exportPath,
    async (route) => {
      requests += 1;
      await gate;
      await route
        .fulfill({
          status: 200,
          headers: {
            "content-type": "text/csv; charset=utf-8",
            "content-disposition": 'attachment; filename="mtg-collections-2026-10-21.csv"',
          },
          body: "Binder Name,Binder Type,Name\r\nAlpha,binder,Fixture Card\r\n",
        })
        .catch(() => undefined);
    },
  );
  await page.goto("/#collection");
  await expect(collectionsRegion(page)).toBeVisible();

  const dialog = await openExportDialog(page);
  await page.evaluate(() => {
    const button = document.querySelector<HTMLButtonElement>(".collection-options-dialog__primary");
    button?.click();
    button?.click();
  });
  await expect.poll(() => requests).toBe(1);
  await expect(dialog.getByRole("button", { name: "Preparing…", exact: true })).toBeDisabled();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  release?.();
  await page.waitForTimeout(500);
  expect(downloads, "a closed dialog cannot download a late response").toBe(0);
});

test("collection option dialogs dismiss on the backdrop only while idle @mobile", async ({ page }) => {
  await mockOverview(page);
  await page.goto("/#collection");
  await expect(collectionsRegion(page)).toBeVisible();
  const trigger = collectionOptionsTrigger(page);

  const exportDialog = await openExportDialog(page);
  await exportDialog.getByRole("heading", { name: "Export all collections", exact: true }).click();
  await expect(exportDialog).toBeVisible();
  const bounds = await exportDialog.boundingBox();
  expect(bounds).not.toBeNull();
  // A drag that starts inside the dialog and ends on the backdrop is a text
  // selection, not a dismissal.
  await page.mouse.move(bounds!.x + bounds!.width / 2, bounds!.y + bounds!.height / 2);
  await page.mouse.down();
  await page.mouse.move(5, 5, { steps: 4 });
  await page.mouse.up();
  await expect(exportDialog).toBeVisible();
  await page.mouse.click(5, 5);
  await expect(exportDialog).toHaveCount(0);
  await expect(trigger).toBeFocused();

  const settings = await openSettingsDialog(page);
  const hideValues = settings.getByRole("checkbox", { name: /Hide overview values/ });
  await hideValues.check();
  await page.mouse.click(5, 5);
  await expect(settings, "an unsaved display edit keeps the dialog open").toBeVisible();
  await hideValues.uncheck();
  await page.mouse.click(5, 5);
  await expect(settings).toHaveCount(0);
  await expect(trigger).toBeFocused();

  await page.setViewportSize({ width: 320, height: 640 });
  const compact = await openExportDialog(page);
  await page.mouse.click(5, 5);
  await expect(compact).toHaveCount(0);
});

test("an export awaiting its response ignores backdrop dismissal while Escape still closes", async ({ page }) => {
  await mockOverview(page);
  let release!: () => void;
  const gate = new Promise<void>((done) => {
    release = done;
  });
  await page.route(
    (url) => url.pathname === exportPath,
    async (route) => {
      await gate;
      await route
        .fulfill({
          status: 200,
          headers: {
            "content-type": "text/csv; charset=utf-8",
            "content-disposition": 'attachment; filename="mtg-collections-2026-10-21.csv"',
          },
          body: "Binder Name,Binder Type,Name\r\nAlpha,binder,Fixture Card\r\n",
        })
        .catch(() => undefined);
    },
  );
  try {
    await page.goto("/#collection");
    await expect(collectionsRegion(page)).toBeVisible();
    const dialog = await openExportDialog(page);
    await dialog.getByRole("button", { name: "Export CSV", exact: true }).click();
    await expect(dialog.getByRole("button", { name: "Preparing…", exact: true })).toBeDisabled();
    await page.mouse.click(5, 5);
    await expect(dialog, "a pending export ignores the backdrop").toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
  } finally {
    release();
  }
});

test("display settings hide visual and accessible values, persist on reload, and Cancel does not save", async ({
  page,
}) => {
  await mockOverview(page);
  const writes: string[] = [];
  page.on("request", (request) => {
    if (request.method() !== "GET") writes.push(`${request.method()} ${new URL(request.url()).pathname}`);
  });
  await page.goto("/#collection");
  await expect(collectionsRegion(page)).toBeVisible();
  const region = collectionsRegion(page);
  const alpha = () => region.locator(".collection-overview-entry").filter({ hasText: "Alpha" }).first();
  await expect(alpha().locator('[aria-label="Current collection value"]')).toHaveCount(1);
  await expect(alpha().locator(".collection-overview-coverage")).toHaveCount(0);
  await expect(alpha()).toContainText("5 Cards");
  expect(await alpha().getAttribute("title")).toContain("current sourced value");

  const settings = await openSettingsDialog(page);
  const hideValues = settings.getByRole("checkbox", { name: /Hide overview values/ });
  await expect(hideValues).not.toBeChecked();
  await hideValues.check();
  await settings.getByRole("button", { name: "Save", exact: true }).click();
  await expect(settings).toHaveCount(0);

  await expect(alpha().locator('[aria-label="Current collection value"]')).toHaveCount(0);
  await expect(alpha().locator(".collection-overview-coverage")).toHaveCount(0);
  await expect(alpha()).toContainText("5 Cards");
  const hiddenTitle = await alpha().getAttribute("title");
  expect(hiddenTitle).not.toBeNull();
  expect(hiddenTitle!).not.toMatch(/\$|sourced|priced/iu);
  await expect(region).not.toContainText("$12.34");

  await page.reload();
  await expect(collectionsRegion(page)).toBeVisible();
  await expect(alpha().locator('[aria-label="Current collection value"]')).toHaveCount(0);
  await expect(alpha().locator(".collection-overview-coverage")).toHaveCount(0);

  const reopened = await openSettingsDialog(page);
  const persisted = reopened.getByRole("checkbox", { name: /Hide overview values/ });
  await expect(persisted).toBeChecked();
  await persisted.uncheck();
  await reopened.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(reopened).toHaveCount(0);

  await page.reload();
  await expect(collectionsRegion(page)).toBeVisible();
  await expect(alpha().locator('[aria-label="Current collection value"]')).toHaveCount(0);
  expect(writes, "display preferences never write through the API").toEqual([]);
});

test("Reset restores visible values without touching unrelated preferences", async ({ page }) => {
  await mockOverview(page);
  await page.goto("/#collection");
  await expect(collectionsRegion(page)).toBeVisible();
  await page.evaluate(() => {
    localStorage.setItem(
      "mtg-tool.collection-display.v1",
      JSON.stringify({ version: 1, hideOverviewValues: true, unrelated: "kept" }),
    );
  });
  await page.reload();
  await expect(collectionsRegion(page)).toBeVisible();
  const alpha = collectionsRegion(page).locator(".collection-overview-entry").filter({ hasText: "Alpha" }).first();
  await expect(alpha.locator('[aria-label="Current collection value"]')).toHaveCount(0);

  const settings = await openSettingsDialog(page);
  await settings.getByRole("button", { name: "Reset", exact: true }).click();
  await expect(settings).toHaveCount(0);
  await expect(alpha.locator('[aria-label="Current collection value"]')).toHaveCount(1);
  const stored = await page.evaluate(() => localStorage.getItem("mtg-tool.collection-display.v1"));
  expect(JSON.parse(stored!)).toEqual({ version: 1, hideOverviewValues: false, unrelated: "kept" });
});

for (const width of [1280, 390]) {
  test(`import overlay is a square sheet with grouped actions at ${width}px @mobile`, async ({ page }) => {
    await mockOverview(page);
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/#collection");
    await expect(collectionsRegion(page)).toBeVisible();
    const anchor = collectionOptionsTrigger(page);
    const panel = await revealCollectionImport(page);
    await expect(panel.getByRole("heading", { name: "Import", exact: true })).toBeVisible();
    for (const name of ["Text", "CSV file"])
      await expect(panel.getByRole("radio", { name, exact: true })).toBeVisible();
    const textRadio = panel.getByRole("radio", { name: "Text", exact: true });
    const csvRadio = panel.getByRole("radio", { name: "CSV file", exact: true });
    // ManaBox starts on plain Text; one Tab stop at the checked radio, arrows
    // move inside the native group.
    await expect(textRadio).toBeChecked();
    await expect(textRadio).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(panel.getByLabel("Import text", { exact: true })).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await expect(textRadio).toBeFocused();
    await page.keyboard.press("ArrowRight");
    await expect(csvRadio).toBeChecked();
    await expect(csvRadio).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(panel.getByLabel("Import CSV", { exact: true })).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await expect(csvRadio).toBeFocused();
    await page.keyboard.press("ArrowLeft");
    await expect(textRadio).toBeChecked();
    // Both importers announce the file picker by its visible label.
    await expect(panel.getByLabel("From file", { exact: true })).toHaveAttribute("type", "file");
    const help = panel.getByRole("button", { name: "Help", exact: true });
    await help.click();
    const helpText = panel.getByText("Text: one card per line", { exact: false });
    await expect(helpText).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(panel).toBeVisible();
    await expect(helpText).toHaveCount(0);
    await expect(help).toBeFocused();
    for (const name of ["Paste", "Help", "Cancel", "Review import"]) {
      await expect(panel.getByRole("button", { name, exact: true })).toBeVisible();
    }
    await expect(panel.getByText("From file", { exact: true })).toBeVisible();
    await expect(panel.getByText("Card name language")).toHaveCount(0);

    const box = (await panel.boundingBox())!;
    if (width === 1280) {
      expect(box.width).toBeGreaterThanOrEqual(440);
      expect(box.width).toBeLessThanOrEqual(490);
      expect(box.height / box.width).toBeGreaterThan(0.8);
      expect(box.height / box.width).toBeLessThan(1.25);
    } else {
      expect(box.width).toBeLessThanOrEqual(390);
    }
    const cancel = (await panel.getByRole("button", { name: "Cancel", exact: true }).boundingBox())!;
    const ok = (await panel.getByRole("button", { name: "Review import", exact: true }).boundingBox())!;
    expect(ok.x - (cancel.x + cancel.width), "Cancel and Review import sit together").toBeLessThan(24);
    expect(box.x + box.width - (ok.x + ok.width), "Review import is at the bottom right").toBeLessThan(40);

    const axe = await new AxeBuilder({ page }).include("dialog.collection-import-sheet").analyze();
    expect(axe.violations.filter(({ impact }) => impact === "serious" || impact === "critical")).toEqual([]);

    await page.keyboard.press("Escape");
    await expect(panel).toHaveCount(0);
    await expect(anchor).toBeFocused();

    await revealCollectionImport(page);
    await page.mouse.click(2, 2);
    await expect(collectionImportPanel(page)).toHaveCount(0);
    await expect(anchor).toBeFocused();
  });
}

test("choosing a binder tile starts the import with no second confirmation", async ({ page }) => {
  await mockOverview(page);
  await mockNamedImport(page, 200);
  await page.goto("/#collection");
  await expect(collectionsRegion(page)).toBeVisible();
  const previews: Array<{ destination?: { kind?: string; collectionId?: string } }> = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/collection/named/import/preview")
      previews.push(request.postDataJSON());
  });
  await stageCollectionFile(
    page,
    "tile.csv",
    `scryfall_id,quantity,finish
${printingId},1,foil
`,
  );
  const panel = collectionImportPanel(page);
  await expect(panel.getByRole("heading", { name: "Choose a binder", exact: true })).toBeVisible();
  // Every binder takes a file, the hand-made one too.
  await expect(panel.locator(".binder-picker-card")).toHaveCount(3);
  const tiles = panel.getByRole("radio");
  await tiles.first().focus();
  await page.keyboard.press("ArrowDown");
  await expect(tiles.nth(1)).toBeFocused();
  await page.keyboard.press("Home");
  await expect(tiles.first()).toBeFocused();
  await panel.getByRole("radio", { name: /^Alpha, 5 cards$/u }).click();
  await expect.poll(() => previews.length).toBe(1);
  expect(previews[0]?.destination).toEqual({ kind: "existing", collectionId: alphaId });
});

test("an art-cover binder's dots stay above the cover scrim and open the menu @mobile", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await mockOverview(page, [
    ...overview.collections,
    {
      collectionId: "55555555-5555-4555-8555-555555555555",
      displayName: "Charlie",
      accentColor: null,
      coverImage: null,
      kind: "manual",
      activeSnapshotId: null,
      totalLots: 0,
      totalQuantity: 0,
      currentValue: { state: "unknown", reason: "no-price", pricedLots: 0, pricedQuantity: 0 },
    },
  ]);
  await page.addInitScript(
    ({ id, image }) =>
      window.localStorage.setItem(`mtg-tool.binder-presentation.${id}`, JSON.stringify({ color: "#03A9F4", image })),
    { id: alphaId, image: lightArt },
  );
  await page.goto("/#collection");
  await expect(collectionsRegion(page)).toBeVisible();

  const artTile = page.locator(`[data-collection-id="${alphaId}"]`);
  await expect(artTile.locator(".collection-overview-cover")).toHaveAttribute("src", lightArt);
  const artTrigger = artTile.getByRole("button", { name: "Alpha options" });
  await expect(artTrigger).toBeVisible();

  // The cover gradient's positive z-index used to paint over this sibling trigger.
  const centre = await artTrigger.evaluate((button) => {
    const rect = button.getBoundingClientRect();
    const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
    const style = getComputedStyle(button);
    return {
      hitLabel: hit?.closest("button")?.getAttribute("aria-label") ?? null,
      background: style.backgroundColor,
      color: style.color,
      textShadow: style.textShadow,
    };
  });
  expect(centre.hitLabel).toBe("Alpha options");
  // #402 replaced the resting dark box with a legible shadow; the scrim returns on hover.
  expect(centre.background).toBe("rgba(0, 0, 0, 0)");
  expect(centre.color).toBe("rgb(230, 223, 211)");
  expect(centre.textShadow).toBe("rgb(0, 0, 0) 0px 1px 5px");
  await artTrigger.hover();
  await expect
    .poll(() => artTrigger.evaluate((button) => getComputedStyle(button).backgroundColor))
    .toBe("color(srgb 0.0588235 0.0588235 0.0588235 / 0.62)");

  await artTrigger.click();
  const menu = artTile.locator(".binder-box-menu__panel");
  await expect(menu).toBeVisible();
  await expect(menu.getByRole("button", { name: "Edit", exact: true })).toBeVisible();

  // The wrapped fourth tile puts Charlie's dots under this open panel, so where they
  // overlap the panel's item must win the hit test, not Charlie's trigger.
  const neighbourTrigger = page
    .locator('[data-collection-id="55555555-5555-4555-8555-555555555555"]')
    .getByRole("button", { name: "Charlie options" });
  const neighbourBox = await neighbourTrigger.boundingBox();
  const panelBox = await menu.boundingBox();
  expect(neighbourBox).not.toBeNull();
  expect(panelBox).not.toBeNull();
  const overlap = {
    left: Math.max(neighbourBox!.x, panelBox!.x),
    right: Math.min(neighbourBox!.x + neighbourBox!.width, panelBox!.x + panelBox!.width),
    top: Math.max(neighbourBox!.y, panelBox!.y),
    bottom: Math.min(neighbourBox!.y + neighbourBox!.height, panelBox!.y + panelBox!.height),
  };
  expect(overlap.right, "the open panel must overlap Charlie's dots").toBeGreaterThan(overlap.left);
  expect(overlap.bottom, "the open panel must overlap Charlie's dots").toBeGreaterThan(overlap.top);
  const overlapHit = await page.evaluate(
    ({ x, y }) => {
      const button = document.elementFromPoint(x, y)?.closest("button");
      return {
        inPanel: !!button?.closest(".binder-box-menu__panel"),
        label: button?.getAttribute("aria-label") ?? null,
      };
    },
    { x: (overlap.left + overlap.right) / 2, y: (overlap.top + overlap.bottom) / 2 },
  );
  expect(overlapHit).toEqual({ inPanel: true, label: null });
  await expect(menu.getByRole("button").last()).toHaveText("Delete");

  await page.keyboard.press("Escape");

  const plainTile = page.locator(`[data-collection-id="${bravoId}"]`);
  const plainTrigger = plainTile.getByRole("button", { name: "Bravo options" });
  await plainTrigger.click();
  await expect(plainTile.locator(".binder-box-menu__panel")).toBeVisible();
});

const SCROLL_SET_TOTAL = 75;

function cardSetRows(offset: number, limit: number) {
  return Array.from({ length: Math.max(0, Math.min(limit, SCROLL_SET_TOTAL - offset)) }, (_, index) => {
    const number = offset + index;
    return {
      setCode: `q${String(number).padStart(3, "0")}`,
      setName: `Scroll set ${number + 1}`,
      printingCount: 12,
      releasedAt: { state: "unknown", reason: "unresolved" },
      rarity: { state: "unknown", reason: "unresolved" },
    };
  });
}

function collectionSetRows(offset: number, limit: number) {
  return Array.from({ length: Math.max(0, Math.min(limit, SCROLL_SET_TOTAL - offset)) }, (_, index) => {
    const number = offset + index;
    return {
      setCode: `q${String(number).padStart(3, "0")}`,
      setName: `Scroll set ${number + 1}`,
      releasedAt: { state: "unknown", reason: "not-in-source" },
      totalCards: 20,
      ownedCards: 1,
      completionPercent: 5,
    };
  });
}

test("scrolling the Cards set list loads the next set batch without a click", async ({ page }) => {
  test.setTimeout(30000);
  await page.setViewportSize({ width: 1280, height: 900 });
  const offsets: number[] = [];
  await page.route(
    (url) => url.pathname === "/api/sets",
    async (route) => {
      const url = new URL(route.request().url());
      const offset = Number(url.searchParams.get("offset") ?? "0");
      const limit = Number(url.searchParams.get("limit") ?? "60");
      offsets.push(offset);
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ offset, limit, totalSets: SCROLL_SET_TOTAL, sets: cardSetRows(offset, limit) }),
      });
    },
  );
  await page.goto("/#cards");
  await page.locator(".cards-screen").getByRole("button", { name: "Set", exact: true }).click();
  const options = page.locator(".set-directory-grid .set-option");
  await expect(options).toHaveCount(60);
  await expect(page.getByRole("button", { name: /Load more results/ })).toBeVisible();
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await expect.poll(async () => options.count(), { timeout: 15000 }).toBe(SCROLL_SET_TOTAL);
  expect(offsets).toContain(60);
  await expect(page.getByRole("button", { name: /Load more results/ })).toHaveCount(0);
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await expect(page.getByRole("button", { name: "Open chat", exact: true })).toBeVisible();
  await mkdir(".local/qa", { recursive: true });
  await page.screenshot({ path: ".local/qa/cards-sets-scrolled.png" });
});

test("scrolling a binder's set list loads the next set batch without a click", async ({ page }) => {
  test.setTimeout(30000);
  await page.setViewportSize({ width: 1280, height: 900 });
  await mockOverview(page);
  const offsets: number[] = [];
  await page.route(
    (url) => url.pathname === `/api/collection/named/collections/${alphaId}`,
    async (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          collectionId: alphaId,
          displayName: "Alpha",
          accentColor: null,
          coverImage: null,
          activeSnapshotId: "snapshot-alpha",
          previousSnapshotId: null,
          sourceKind: "manual",
          kind: "manual",
          totalLots: 0,
          totalQuantity: 0,
          matchingLots: 0,
          matchingQuantity: 0,
          offset: 0,
          limit: 60,
          currentValue: { state: "unknown", reason: "no-known-prices", pricedLots: 0, pricedQuantity: 0 },
          items: [],
        }),
      }),
  );
  await page.route(
    (url) => url.pathname === `/api/collection/named/collections/${alphaId}/sets`,
    async (route) => {
      const url = new URL(route.request().url());
      const offset = Number(url.searchParams.get("offset") ?? "0");
      const limit = Number(url.searchParams.get("limit") ?? "60");
      offsets.push(offset);
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          offset,
          limit,
          totalSets: SCROLL_SET_TOTAL,
          sets: collectionSetRows(offset, limit),
        }),
      });
    },
  );
  await page.goto(`/#collection/named/${alphaId}`);
  const screen = page.locator(".collection-page:not(.collection-overview):visible");
  await expect(screen.getByRole("heading", { name: "Alpha", exact: true })).toBeVisible();
  await screen
    .getByRole("group", { name: "Collection search mode", exact: true })
    .getByRole("button", { name: "Set", exact: true })
    .click();
  const options = screen.locator(".collection-set-directory .collection-set-option");
  await expect(options).toHaveCount(60);
  await expect(screen.getByRole("button", { name: /Load more results/ })).toBeVisible();
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await expect.poll(async () => options.count(), { timeout: 15000 }).toBe(SCROLL_SET_TOTAL);
  expect(offsets).toContain(60);
  await expect(screen.getByRole("button", { name: /Load more results/ })).toHaveCount(0);
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await expect(page.getByRole("button", { name: "Open chat", exact: true })).toBeVisible();
  await mkdir(".local/qa", { recursive: true });
  await page.screenshot({ path: ".local/qa/binder-sets-scrolled.png" });
});
