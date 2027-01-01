import { readFile } from "node:fs/promises";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { openCollectionOptions } from "./collection-import-helpers.js";

const binderId = "11111111-1111-4111-8111-111111111111";
const bravoId = "44444444-4444-4444-8444-444444444444";
const registeredDeckId = "22222222-2222-4222-8222-222222222222";
const versionId = "33333333-3333-4333-8333-333333333333";

const binder = {
  collectionId: binderId,
  displayName: "Alpha Binder",
  accentColor: null,
  coverImage: null,
  kind: "import",
  activeSnapshotId: "snapshot-alpha",
  totalLots: 1,
  totalQuantity: 3,
  currentValue: { state: "unknown", reason: "no-price", pricedLots: 0, pricedQuantity: 0 },
};
const bravo = {
  collectionId: bravoId,
  displayName: "Bravo Binder",
  accentColor: null,
  coverImage: null,
  kind: "import",
  activeSnapshotId: "snapshot-bravo",
  totalLots: 1,
  totalQuantity: 1,
  currentValue: { state: "unknown", reason: "no-price", pricedLots: 0, pricedQuantity: 0 },
};
const registeredDeck = {
  kind: "registered-deck",
  id: registeredDeckId,
  displayName: "Registered Deck",
  quantity: 3,
  builtVersionId: versionId,
  currentVersionId: versionId,
};
const deckSummary = {
  deckId: registeredDeckId,
  createdAt: "2026-11-01T00:00:00.000Z",
  updatedAt: "2026-12-01T12:00:00.000Z",
  versionId,
  revision: 1,
  title: "Registered Deck",
  entryCount: 3,
  commanderColors: [],
  commanderColorState: "none",
  artwork: null,
  registered: true,
};
const binderCsv = "Binder Name,Binder Type,Name\r\nAlpha Binder,binder,Alpha Only Card\r\n";
const allCollectionsCsv = "Binder Name,Binder Type,Name\r\nAlpha Binder,binder,All Collections Card\r\n";

function physicalAvailable() {
  return {
    state: "available",
    sourceHeads: [
      { collectionId: binderId, activeSnapshotId: binder.activeSnapshotId },
      { collectionId: bravoId, activeSnapshotId: bravo.activeSnapshotId },
    ],
    ownedQuantity: 7,
    binderQuantity: binder.totalQuantity + bravo.totalQuantity,
    registeredQuantity: registeredDeck.quantity,
    locations: [
      {
        kind: "binder",
        id: binderId,
        displayName: binder.displayName,
        quantity: binder.totalQuantity,
        activeSnapshotId: binder.activeSnapshotId,
      },
      {
        kind: "binder",
        id: bravoId,
        displayName: bravo.displayName,
        quantity: bravo.totalQuantity,
        activeSnapshotId: bravo.activeSnapshotId,
      },
      registeredDeck,
    ],
  };
}

function lifecycle(row: typeof binder) {
  return {
    collectionId: row.collectionId,
    canDelete: true,
    reason: null,
    displayName: row.displayName,
    activeSnapshotId: row.activeSnapshotId,
    deletion: { registeredDecks: [], registeredCopies: 0, relocatedCopies: 0 },
  };
}

function registration(deckId: string) {
  return {
    state: "available",
    registration: {
      deckId,
      collectionId: "77777777-7777-4777-8777-777777777777",
      registeredAt: "2026-11-01T00:00:00.000Z",
      builtVersionId: versionId,
      copyCount: 3,
    },
  };
}

function menu(page: Page, name: string): Locator {
  return page.getByRole("menu", { name, exact: true });
}

function menuItems(page: Page, name: string): Locator {
  return menu(page, name).getByRole("menuitem");
}

/** Right-click a non-interactive heading without locator auto-scroll. */
async function rightClickHeading(page: Page, selector: string) {
  await page.locator(selector).evaluate((element) => {
    element.dispatchEvent(
      new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        button: 2,
        clientX: 20,
        clientY: 120,
      }),
    );
  });
}

async function axeClean(page: Page) {
  const results = await new AxeBuilder({ page }).analyze();
  expect(
    results.violations.filter(({ impact }) => impact === "serious" || impact === "critical"),
    JSON.stringify(results.violations.map(({ id, impact }) => ({ id, impact }))),
  ).toEqual([]);
}

/** Put the tile fully in view and right-click it without locator auto-scroll. */
async function rightClickTile(page: Page, tile: Locator) {
  await page.evaluate(() => {
    document.documentElement.style.scrollBehavior = "auto";
  });
  await tile.evaluate((element) => element.scrollIntoView({ block: "center" }));
  await page.evaluate(() => {
    document.documentElement.style.scrollBehavior = "";
  });
  await page.waitForTimeout(50);
  const box = await tile.boundingBox();
  if (!box) throw new Error("Tile is not visible for a right-click.");
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2, { button: "right" });
}

async function mockCollections(page: Page, options: { bravoLifecycleGate?: Promise<void> } = {}) {
  let binderExportMode: "ok" | "error" | "non-json-500" = "ok";
  const binderExportUrls: string[] = [];
  let allCollectionsRequests = 0;
  await page.route(
    (url) => url.pathname === "/api/collection/named/collections",
    (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ state: "available", collections: [binder, bravo] }),
      }),
  );
  await page.route(
    (url) => url.pathname === "/api/physical/locations",
    (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(physicalAvailable()),
      }),
  );
  await page.route(
    (url) => url.pathname === `/api/collection/named/collections/${binderId}/lifecycle`,
    (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(lifecycle(binder)) }),
  );
  await page.route(
    (url) => url.pathname === `/api/collection/named/collections/${bravoId}/lifecycle`,
    async (route) => {
      await options.bravoLifecycleGate;
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(lifecycle(bravo)) });
    },
  );
  await page.route(
    (url) => url.pathname === `/api/collection/named/collections/${binderId}/export.csv`,
    (route) => {
      binderExportUrls.push(route.request().url());
      if (binderExportMode === "non-json-500") {
        return route.fulfill({
          status: 500,
          headers: { "content-type": "text/html; charset=utf-8" },
          body: "<html>not the API</html>",
        });
      }
      return binderExportMode === "error"
        ? route.fulfill({
            status: 503,
            contentType: "application/json",
            body: JSON.stringify({
              error: "Named collection metadata is not available",
              code: "named-collection-metadata-absent",
            }),
          })
        : route.fulfill({
            status: 200,
            headers: { "content-type": "text/csv; charset=utf-8" },
            body: binderCsv,
          });
    },
  );
  await page.route(
    (url) => url.pathname === "/api/collection/named/collections/export.csv",
    (route) => {
      allCollectionsRequests += 1;
      return route.fulfill({
        status: 200,
        headers: {
          "content-type": "text/csv; charset=utf-8",
          "content-disposition": 'attachment; filename="mtg-collections-2026-11-01.csv"',
        },
        body: allCollectionsCsv,
      });
    },
  );
  await page.route(
    (url) => url.pathname === "/api/decks",
    (route) =>
      route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ decks: [deckSummary] }) }),
  );
  await page.route(
    (url) => url.pathname === `/api/decks/${registeredDeckId}/registered`,
    (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(registration(registeredDeckId)),
      }),
  );
  await page.route(
    (url) => url.pathname === `/api/decks/${registeredDeckId}/export/manabox.txt`,
    (route) => route.fulfill({ status: 200, contentType: "text/plain", body: "3 Fixture Card" }),
  );
  await page.route(
    (url) => url.pathname === `/api/decks/${registeredDeckId}`,
    (route) =>
      route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ document: null }) }),
  );
  return {
    binderExportUrls,
    allCollectionsRequests: () => allCollectionsRequests,
    failBinderExport: () => {
      binderExportMode = "error";
    },
    failBinderExportWithNonJson500: () => {
      binderExportMode = "non-json-500";
    },
    resetBinderExport: () => {
      binderExportMode = "ok";
    },
  };
}

async function openOverview(page: Page, hash = "/#collection") {
  await page.goto(hash);
  await expect(page.locator(".collection-overview")).toBeVisible();
}

test("Collections right-click menus: empty space, binder tile and registered deck tile", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "chromium-desktop", "Both widths are checked in one desktop run.");
  test.setTimeout(60_000);
  let releaseBravoLifecycle!: () => void;
  const bravoLifecycleGate = new Promise<void>((resolve) => {
    releaseBravoLifecycle = resolve;
  });
  const mock = await mockCollections(page, { bravoLifecycleGate });

  for (const viewport of [
    { width: 1280, height: 900 },
    { width: 390, height: 844 },
  ]) {
    await page.setViewportSize(viewport);
    await openOverview(page);
    const pageSection = page.locator("section.collection-overview");

    // Right-clicking the workable area below the screen (but above the footer)
    // opens the same menu, while an input keeps its native menu.
    await page.evaluate(() => {
      const gap = document.createElement("div");
      gap.id = "workable-area-gap";
      gap.style.height = "120px";
      document.querySelector("main")!.append(gap);
    });
    const gap = page.locator("#workable-area-gap");
    await page.evaluate(() => {
      document.documentElement.style.scrollBehavior = "auto";
    });
    await gap.scrollIntoViewIfNeeded();
    await page.evaluate(() => {
      document.documentElement.style.scrollBehavior = "";
    });
    await page.waitForTimeout(50);
    const gapBox = await gap.boundingBox();
    if (!gapBox) throw new Error("Workable-area gap is not visible.");
    await page.mouse.click(gapBox.x + gapBox.width / 2, gapBox.y + gapBox.height / 2, { button: "right" });
    await expect(menu(page, "Collection actions")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(menu(page, "Collection actions")).toHaveCount(0);
    expect(
      await page.evaluate(() => {
        const input = document.createElement("input");
        document.querySelector("main")!.append(input);
        const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 });
        input.dispatchEvent(event);
        input.remove();
        return event.defaultPrevented;
      }),
    ).toBe(false);
    await page.evaluate(() => {
      document.querySelector("#workable-area-gap")?.remove();
      // Back to the top at once: a smooth scroll during the next right-click would dismiss its menu.
      window.scrollTo({ top: 0, behavior: "instant" });
    });

    // Empty space: the same actions as the Collection options ⋮ menu.
    await page.locator(".collection-overview").click({ button: "right", position: { x: 5, y: 5 } });
    await expect(menu(page, "Collection actions")).toBeVisible();
    const emptyMenuLabels = await menuItems(page, "Collection actions").allTextContents();
    expect(emptyMenuLabels).toEqual(["Import", "Export all collections", "New binder", "Settings"]);
    await axeClean(page);
    await page.keyboard.press("Escape");
    await expect(menu(page, "Collection actions")).toHaveCount(0);
    await expect(pageSection).toBeFocused();

    // Import opens the existing sheet; Export all opens the existing dialog; New binder opens the existing dialog.
    await page.locator(".collection-overview").click({ button: "right", position: { x: 5, y: 5 } });
    await menuItems(page, "Collection actions").filter({ hasText: "Import" }).click();
    await expect(page.getByRole("dialog", { name: "Import", exact: true })).toBeVisible();
    await page.keyboard.press("Escape");

    await page.locator(".collection-overview").click({ button: "right", position: { x: 5, y: 5 } });
    await menuItems(page, "Collection actions").filter({ hasText: "Export all" }).click();
    await expect(page.getByRole("dialog", { name: "Export all collections", exact: true })).toBeVisible();
    await page.keyboard.press("Escape");

    await page.locator(".collection-overview").click({ button: "right", position: { x: 5, y: 5 } });
    await menuItems(page, "Collection actions").filter({ hasText: "New binder" }).click();
    await expect(page.getByRole("dialog", { name: "New binder", exact: true })).toBeVisible();
    await page.keyboard.press("Escape");

    await page.locator(".collection-overview").click({ button: "right", position: { x: 5, y: 5 } });
    await menuItems(page, "Collection actions").filter({ hasText: "Settings" }).click();
    await expect(page.getByRole("dialog", { name: "Collection display", exact: true })).toBeVisible();
    await page.keyboard.press("Escape");

    // The ⋮ options panel lists exactly the right-click items, in the same order.
    const optionsPanel = await openCollectionOptions(page);
    // Each panel button adds a sub-label under the same item name as the right-click menu.
    await expect(optionsPanel.getByRole("button")).toHaveText(
      emptyMenuLabels.map((label) => new RegExp(`^${label}`, "u")),
    );
    await page.keyboard.press("Escape");

    // The binder tile menu matches the three-dot actions, with Delete last.
    const binderTile = page.getByRole("link", { name: "Alpha Binder", exact: true });
    await rightClickTile(page, binderTile);
    await expect(menu(page, "Alpha Binder actions")).toBeVisible();
    expect(await menuItems(page, "Alpha Binder actions").allTextContents()).toEqual([
      "Edit",
      "Export",
      "Merge with",
      "Merge cards",
      "Reset paid prices",
      "Delete",
    ]);
    const binderDelete = menuItems(page, "Alpha Binder actions").filter({ hasText: "Delete" });
    await expect(binderDelete).toHaveClass(/deck-context-menu__danger/u);
    await expect(binderDelete).not.toHaveAttribute("aria-disabled", "true");
    await axeClean(page);
    await page.keyboard.press("Escape");
    await expect(binderTile).toBeFocused();

    await rightClickTile(page, binderTile);
    await page.getByRole("menuitem", { name: "Merge with", exact: true }).click();
    const mergePicker = page.getByRole("dialog", { name: "Merge “Alpha Binder” with" });
    await expect(mergePicker.getByRole("radio", { name: "Bravo Binder, 1 card" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(mergePicker).toBeHidden();
    await expect(binderTile).toBeFocused();

    if (viewport.width === 1280) {
      // A's cached delete decision must not enable B's Delete while B is checked.
      const bravoTile = page.getByRole("link", { name: "Bravo Binder", exact: true });
      await rightClickTile(page, bravoTile);
      const bravoDelete = menuItems(page, "Bravo Binder actions").filter({ hasText: "Delete" });
      await expect(bravoDelete).toHaveAttribute("aria-disabled", "true");
      await expect(bravoDelete).toHaveAttribute("title", "Checking…");
      releaseBravoLifecycle();
      await expect(bravoDelete).not.toHaveAttribute("aria-disabled", "true");
      await page.keyboard.press("Escape");
      await expect(bravoTile).toBeFocused();
    }

    // A right-click on the tile never opens the empty-space menu.
    await expect(menu(page, "Collection actions")).toHaveCount(0);

    // Shift+F10 opens the same tile menu on the focused tile.
    await binderTile.focus();
    await page.keyboard.press("Shift+F10");
    await expect(menu(page, "Alpha Binder actions")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(binderTile).toBeFocused();

    // Export downloads exactly this binder's CSV, not the all-collections file.
    await rightClickTile(page, binderTile);
    const exportCountBefore = mock.binderExportUrls.length;
    const downloadPromise = page.waitForEvent("download");
    await menuItems(page, "Alpha Binder actions").filter({ hasText: "Export" }).click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toContain("Alpha Binder");
    const exportPath = await download.path();
    expect(exportPath).not.toBeNull();
    expect(await readFile(exportPath!, "utf8")).toContain("Alpha Only Card");
    expect(await readFile(exportPath!, "utf8")).not.toContain("All Collections Card");
    expect(mock.binderExportUrls).toHaveLength(exportCountBefore + 1);
    const exportUrl = new URL(mock.binderExportUrls.at(-1)!);
    expect(exportUrl.pathname).toContain(`/api/collection/named/collections/${binderId}/export.csv`);
    expect(exportUrl.searchParams.get("format")).toBe("generic-collection-csv");
    expect(mock.allCollectionsRequests(), "per-binder export never reads the all-collections file").toBe(0);
    const successToast = page.locator(".deck-message");
    await expect(successToast).toHaveAttribute("role", "status");
    await expect(successToast).toContainText("Downloaded Alpha Binder CSV.");
    await expect(successToast).toHaveCount(0, { timeout: 8_000 });

    // The scoped route's 503 (metadata unavailable) becomes the shared bottom-right toast.
    mock.failBinderExport();
    await rightClickTile(page, binderTile);
    await menuItems(page, "Alpha Binder actions").filter({ hasText: "Export" }).click();
    const exportToast = page.locator(".deck-message");
    await expect(exportToast).toHaveAttribute("role", "alert");
    await expect(exportToast).toContainText("Export failed: Named collection metadata is not available");
    await expect(page.locator(".collection-options__notice", { hasText: "Downloaded Alpha Binder CSV." })).toHaveCount(
      0,
    );
    await exportToast.getByRole("button", { name: "Dismiss" }).click();
    await expect(exportToast).toHaveCount(0);
    mock.resetBinderExport();

    // A non-JSON 500 falls back once; the caller's prefix must not double it.
    mock.failBinderExportWithNonJson500();
    await rightClickTile(page, binderTile);
    await menuItems(page, "Alpha Binder actions").filter({ hasText: "Export" }).click();
    const nonJsonAlert = page.locator(".deck-message");
    await expect(nonJsonAlert).toContainText("Export failed: Request failed (500)");
    expect((await nonJsonAlert.textContent())?.match(/Export failed/gu)).toHaveLength(1);
    mock.resetBinderExport();

    // The binder ⋮ Export runs the same per-binder download as the right-click Export.
    const dotsExportCount = mock.binderExportUrls.length;
    const dotsDownload = page.waitForEvent("download");
    await page.getByRole("button", { name: "Alpha Binder options", exact: true }).click();
    await page.locator(".binder-box-menu__panel").getByRole("button", { name: "Export", exact: true }).click();
    expect((await dotsDownload).suggestedFilename()).toContain("Alpha Binder");
    expect(mock.binderExportUrls).toHaveLength(dotsExportCount + 1);
    expect(new URL(mock.binderExportUrls.at(-1)!).pathname).toContain(
      `/api/collection/named/collections/${binderId}/export.csv`,
    );

    // Edit and Delete reach the existing dialogs.
    await rightClickTile(page, binderTile);
    await menuItems(page, "Alpha Binder actions").filter({ hasText: "Edit" }).click();
    await expect(page.getByRole("dialog", { name: "Edit binder", exact: true })).toBeVisible();
    await page.keyboard.press("Escape");

    await rightClickTile(page, binderTile);
    await menuItems(page, "Alpha Binder actions").filter({ hasText: "Delete" }).click();
    await expect(page.getByRole("dialog", { name: `Delete “${binder.displayName}”?`, exact: true })).toBeVisible();
    await page.keyboard.press("Escape");

    // Collections > Decks: a registered deck shows Disassemble instead of Delete.
    await page.setViewportSize(viewport);
    await page.getByRole("button", { name: "Decks", exact: true }).click();
    const deckTile = page.getByRole("link", { name: /Registered Deck/ });
    await expect(deckTile).toContainText("Commander deck");
    await expect(deckTile.getByRole("img", { name: "Commander not set", exact: true })).toBeVisible();
    await rightClickTile(page, deckTile);
    await expect(menu(page, "Registered Deck actions")).toBeVisible();
    expect(await menuItems(page, "Registered Deck actions").allTextContents()).toEqual(["Export", "Disassemble"]);
    await expect(menuItems(page, "Registered Deck actions").filter({ hasText: "Disassemble" })).toHaveClass(
      /deck-context-menu__danger/u,
    );
    await axeClean(page);
    await menuItems(page, "Registered Deck actions").filter({ hasText: "Disassemble" }).click();
    await expect(page.getByRole("dialog", { name: "Disassemble deck", exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
  }
});

test("Collections right-click menus stay open when focus would scroll, and close on a user scroll", async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== "chromium-desktop", "Both widths are checked in the other tests.");
  await mockCollections(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await openOverview(page);
  // Let the mocked list render before injecting, or a later section swap drops the filler.
  await expect(page.locator(".collection-overview-entry")).toHaveCount(2);
  // Give the mock list enough height to scroll a tile partly above the viewport.
  await page.evaluate(() => {
    const filler = document.createElement("div");
    filler.id = "context-menu-test-filler";
    filler.style.height = "1400px";
    document.querySelector("section.collection-overview")!.append(filler);
  });

  // Put the first binder tile partly above the viewport, with a strip visible
  // below the sticky header, without focusing it.
  await page.evaluate(() => {
    const tile = document.querySelector(".collection-overview-entry")!;
    const rect = tile.getBoundingClientRect();
    const headerBottom = document.querySelector("header")!.getBoundingClientRect().bottom;
    const root = document.documentElement;
    const previous = root.style.scrollBehavior;
    root.style.scrollBehavior = "auto";
    window.scrollTo(0, window.scrollY + rect.bottom - Math.min(rect.height - 2, headerBottom + 12));
    root.style.scrollBehavior = previous;
  });
  await page.waitForTimeout(100);
  const geometry = await page.evaluate(() => {
    const rect = document.querySelector(".collection-overview-entry")!.getBoundingClientRect();
    return {
      top: rect.top,
      bottom: rect.bottom,
      height: window.innerHeight,
      chromeBottom: document.querySelector("header")!.getBoundingClientRect().bottom,
    };
  });
  expect(geometry.top).toBeLessThan(0);
  expect(geometry.bottom).toBeGreaterThan(geometry.chromeBottom);

  // A real right-click on the visible slice of the partly hidden tile must not
  // scroll on focus and close it.
  const scrollBeforeOpen = await page.evaluate(() => window.scrollY);
  const tileBox = await page.locator(".collection-overview-entry").first().boundingBox();
  if (!tileBox) throw new Error("Binder tile is not visible for a right-click.");
  const clickY = Math.min(tileBox.y + tileBox.height - 4, geometry.height - 5);
  await page.mouse.click(tileBox.x + 40, clickY, { button: "right" });
  await expect(menu(page, "Alpha Binder actions")).toBeVisible();
  await page.waitForTimeout(300);
  await expect(menu(page, "Alpha Binder actions")).toBeVisible();
  expect(await page.evaluate(() => window.scrollY), "opening the menu must not scroll").toBe(scrollBeforeOpen);
  await axeClean(page);
  await page.keyboard.press("Escape");
  await expect(menu(page, "Alpha Binder actions")).toHaveCount(0);
  await page.waitForTimeout(300);
  expect(await page.evaluate(() => window.scrollY), "closing the menu must not scroll").toBe(scrollBeforeOpen);

  // An empty area below the fold: focus must not scroll the menu shut either.
  await page.evaluate(() => {
    const root = document.documentElement;
    const previous = root.style.scrollBehavior;
    root.style.scrollBehavior = "auto";
    window.scrollTo(0, document.body.scrollHeight);
    root.style.scrollBehavior = previous;
  });
  await page.waitForTimeout(100);
  await page.evaluate(() => {
    const empty = document.querySelector("#context-menu-test-filler")!;
    empty.dispatchEvent(
      new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        button: 2,
        clientX: 10,
        clientY: window.innerHeight - 10,
      }),
    );
  });
  await expect(menu(page, "Collection actions")).toBeVisible();
  await page.waitForTimeout(300);
  await expect(menu(page, "Collection actions")).toBeVisible();
  await axeClean(page);

  // A real user scroll still dismisses it (scroll up from the bottom).
  await page.mouse.wheel(0, -120);
  await expect(menu(page, "Collection actions")).toHaveCount(0);
});

test("Decks right-click menus: empty space keeps Delete on every deck tile", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "chromium-desktop", "Both widths are checked in one desktop run.");
  test.setTimeout(90_000);
  const health = await (await page.request.get("/api/health")).json();
  const headers = { Origin: "http://127.0.0.1:4311", "x-mtg-tool-write-token": health.writeToken };
  const prefix = `context-menu-${Date.now().toString(36)}`;
  const plainTitle = `${prefix} plain deck`;
  const registeredTitle = `${prefix} registered deck`;
  const created: Array<{ deckId: string; versionId: string }> = [];
  for (const title of [plainTitle, registeredTitle]) {
    const response = await page.request.post("/api/decks", { headers, data: { title } });
    expect(response.ok(), await response.text()).toBe(true);
    const document = (await response.json()).document;
    created.push({ deckId: document.deckId, versionId: document.version.versionId });
  }
  const registeredId = created[1]!.deckId;
  const allCollectionsCsv = "Card,Quantity\nFixture Card,1\n";

  try {
    await page.route(
      (url) => url.pathname === "/api/collection/named/collections/export.csv",
      (route) =>
        route.fulfill({
          status: 200,
          headers: {
            "content-type": "text/csv; charset=utf-8",
            "content-disposition": 'attachment; filename="mtg-collections-context-menu.csv"',
          },
          body: allCollectionsCsv,
        }),
    );
    await page.route("**/api/decks", async (route) => {
      const response = await route.fetch();
      const body = await response.json();
      for (const deck of body.decks) if (deck.title === registeredTitle) deck.registered = true;
      await route.fulfill({ response, json: body });
    });
    await page.route(
      (url) => url.pathname === `/api/decks/${registeredId}/registered`,
      (route) =>
        route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify(registration(registeredId)),
        }),
    );

    for (const viewport of [
      { width: 1280, height: 900 },
      { width: 390, height: 844 },
    ]) {
      await page.setViewportSize(viewport);
      await page.goto("/#decks");
      await expect(page.locator(".deck-library")).toBeVisible();
      await page.getByRole("searchbox", { name: "Search", exact: true }).fill(prefix);
      await expect(page.locator(".deck-tile")).toHaveCount(2);
      const section = page.locator("section.decks-screen");

      // The workable area below the screen keeps the custom menu, not the browser's.
      await page.evaluate(() => {
        const gap = document.createElement("div");
        gap.id = "workable-area-gap";
        gap.style.height = `${window.innerHeight}px`;
        document.querySelector("main")!.append(gap);
      });
      const gap = page.locator("#workable-area-gap");
      // A smooth scroll still in flight would dismiss the menu it just opened.
      await page.evaluate(() => {
        document.documentElement.style.scrollBehavior = "auto";
      });
      await gap.scrollIntoViewIfNeeded();
      await page.waitForTimeout(50);
      const scrollBeforeEscape = await page.evaluate(() => window.scrollY);
      expect(scrollBeforeEscape, "the gap must scroll the page to guard the menu close").toBeGreaterThan(0);
      const gapBox = await gap.boundingBox();
      if (!gapBox) throw new Error("Workable-area gap is not visible.");
      await page.mouse.click(gapBox.x + gapBox.width / 2, gapBox.y + gapBox.height / 2, { button: "right" });
      await expect(menu(page, "Deck actions")).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(menu(page, "Deck actions")).toHaveCount(0);
      expect(await page.evaluate(() => window.scrollY), "closing the gap menu must not scroll").toBe(
        scrollBeforeEscape,
      );
      await page.evaluate(() => {
        document.documentElement.style.scrollBehavior = "";
      });

      // Empty space: the deck actions plus the same all-collections Export all
      // the Collections three-dots menu uses.
      await rightClickHeading(page, "#decks-title");
      await expect(menu(page, "Deck actions")).toBeVisible();
      expect(await menuItems(page, "Deck actions").allTextContents()).toEqual([
        "New deck",
        "Import",
        "Export all",
        "Plan decks together",
      ]);
      await axeClean(page);
      const downloadPromise = page.waitForEvent("download");
      await menuItems(page, "Deck actions").filter({ hasText: "Export all" }).click();
      const download = await downloadPromise;
      expect(download.suggestedFilename()).toBe("mtg-collections-context-menu.csv");
      const exportPath = await download.path();
      expect(exportPath).not.toBeNull();
      expect(await readFile(exportPath!, "utf8")).toBe(allCollectionsCsv);
      await expect(page.getByRole("status").filter({ hasText: "All collections CSV downloaded." })).toBeVisible();
      await expect(section).toBeFocused();
      // Removing the gap reflows the page and fires a scroll, so keep it after the
      // heading menu: any scroll would dismiss that menu.
      await page.evaluate(() => document.querySelector("#workable-area-gap")?.remove());

      const plainTile = page.locator(".deck-tile").filter({ hasText: plainTitle });
      const registeredTile = page.locator(".deck-tile").filter({ hasText: registeredTitle });
      for (const [tile, title] of [
        [plainTile, plainTitle],
        [registeredTile, registeredTitle],
      ] as const) {
        await rightClickTile(page, tile);
        await expect(menu(page, `${title} actions`)).toBeVisible();
        expect(await menuItems(page, `${title} actions`).allTextContents()).toEqual([
          "Edit",
          "Open with Builder",
          "Duplicate",
          "Export",
          "Delete",
        ]);
        const remove = menuItems(page, `${title} actions`).filter({ hasText: "Delete" });
        await expect(remove).toHaveClass(/deck-context-menu__danger/u);
        await axeClean(page);
        await page.keyboard.press("Escape");
        await expect(tile).toBeFocused();
        await expect(menu(page, "Deck actions")).toHaveCount(0);
      }

      // Shift+F10 opens the tile menu on the focused tile.
      await registeredTile.focus();
      await page.keyboard.press("Shift+F10");
      await expect(menu(page, `${registeredTitle} actions`)).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(registeredTile).toBeFocused();

      // Export and Edit reach the existing deck dialogs.
      await rightClickTile(page, plainTile);
      await menuItems(page, `${plainTitle} actions`).filter({ hasText: "Export" }).click();
      await expect(page.getByRole("dialog", { name: "Export", exact: true })).toBeVisible();
      await page.keyboard.press("Escape");

      await rightClickTile(page, plainTile);
      await menuItems(page, `${plainTitle} actions`).filter({ hasText: "Edit" }).click();
      await expect(page.getByRole("dialog", { name: "Edit deck", exact: true })).toBeVisible();
      await page.keyboard.press("Escape");

      // Delete on a registered deck opens the existing "disassemble it first" popup.
      await rightClickTile(page, registeredTile);
      await menuItems(page, `${registeredTitle} actions`).filter({ hasText: "Delete" }).click();
      const refusal = page.getByRole("dialog", { name: `Delete ${registeredTitle}`, exact: true });
      await expect(refusal).toBeVisible();
      await expect(refusal).toContainText("You need to disassemble it first.");
      await page.keyboard.press("Escape");

      // The empty-space actions still work from the menu.
      await rightClickHeading(page, "#decks-title");
      await menuItems(page, "Deck actions").filter({ hasText: "New deck" }).click();
      await expect(page.getByRole("dialog", { name: "Create new deck", exact: true })).toBeVisible();
      await page.keyboard.press("Escape");
    }
  } finally {
    for (const { deckId, versionId: currentVersionId } of created) {
      await page.request.delete(`/api/decks/${deckId}`, {
        headers,
        data: { expectedActiveVersionId: currentVersionId },
      });
    }
  }
});
