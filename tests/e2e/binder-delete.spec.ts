// Binder actions on the current registered-deck facet. Each test owns fresh binders.
import { randomUUID } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import { type APIRequestContext, expect, type Locator, type Page, test } from "@playwright/test";
import { importedDestinationLabels, revealCollectionImport, stageCollectionFile } from "./collection-import-helpers.js";

type Lifecycle = {
  collectionId: string;
  canDelete: true;
  reason: null;
  displayName: string;
  activeSnapshotId: string | null;
  deletion: { relocatedCopies: number };
};

type Detail = {
  collectionId: string;
  displayName: string;
  activeSnapshotId: string | null;
  totalQuantity: number;
  items: Array<{ lotId: string; quantity: number; oracleId?: string }>;
};

type Overview = {
  state: "available";
  collections: Array<{
    collectionId: string;
    displayName: string;
    activeSnapshotId: string | null;
    totalQuantity: number;
  }>;
};

async function writeHeaders(request: APIRequestContext) {
  const health = await (await request.get("/api/health")).json();
  return {
    Origin: new URL(test.info().project.use.baseURL ?? "").origin,
    "x-mtg-tool-write-token": health.writeToken as string,
  };
}

async function lifecycle(page: Page, collectionId: string): Promise<Lifecycle> {
  const response = await page.request.get(`/api/collection/named/collections/${collectionId}/lifecycle`);
  expect(response.status(), await response.text()).toBe(200);
  return (await response.json()) as Lifecycle;
}

async function detail(page: Page, collectionId: string): Promise<Detail> {
  const response = await page.request.get(`/api/collection/named/collections/${collectionId}?limit=60`);
  expect(response.status(), await response.text()).toBe(200);
  return (await response.json()) as Detail;
}

async function overview(page: Page): Promise<Overview> {
  const response = await page.request.get("/api/collection/named/collections");
  expect(response.status(), await response.text()).toBe(200);
  return (await response.json()) as Overview;
}

async function fixture(page: Page) {
  const template = (await (await page.request.get("/api/decks/10000000-0000-4000-8000-000000000001")).json()).document;
  const printingId = template.version.entries[0].printing.printingId as string;
  const csvTwo = `quantity,scryfall_id,finish\n2,${printingId},nonfoil\n`;
  const csvFive = `quantity,scryfall_id,finish\n5,${printingId},nonfoil\n`;
  const ids: Record<"alpha" | "bravo" | "manual" | "main", string> = { alpha: "", bravo: "", manual: "", main: "" };
  for (const [key, name] of [
    ["alpha", "Alpha"],
    ["bravo", "Bravo"],
    ["manual", "Manual"],
    ["main", "Every Card"],
  ] as const) {
    if (key === "alpha" || key === "bravo") {
      const preview = await page.request.post("/api/collection/named/import/preview", {
        headers: await writeHeaders(page.request),
        data: { csv: csvTwo, destination: { kind: "new", name } },
      });
      expect(preview.ok(), await preview.text()).toBe(true);
      const review = await preview.json();
      const applied = await page.request.post("/api/collection/named/import/apply", {
        headers: await writeHeaders(page.request),
        data: {
          csv: csvTwo,
          destination: review.destination,
          contentSha256: review.preview.contentSha256,
          sourceContentSha256: review.preview.sourceContentSha256,
          destinationReviewFingerprint: review.destinationReviewFingerprint,
          expectedActiveSnapshotId: review.expectedActiveSnapshotId,
          expectedCatalogReview: review.expectedCatalogReview,
          acknowledgeWarnings: true,
        },
      });
      expect(applied.ok(), await applied.text()).toBe(true);
      ids[key] = review.destination.proposedCollectionId;
    } else {
      const created = await page.request.post("/api/collection/named/collections", {
        headers: await writeHeaders(page.request),
        data: { displayName: name },
      });
      expect(created.ok(), await created.text()).toBe(true);
      ids[key] = (await created.json()).collectionId;
    }
  }
  return { ids, csvTwo, csvFive };
}

async function retireViaApi(page: Page, collection: Pick<Detail, "collectionId" | "displayName" | "activeSnapshotId">) {
  const decision = await lifecycle(page, collection.collectionId);
  return page.request.post(`/api/collection/named/collections/${collection.collectionId}/delete`, {
    headers: await writeHeaders(page.request),
    data: {
      expectedDisplayName: collection.displayName,
      expectedActiveSnapshotId: collection.activeSnapshotId,
      expectedRelocatedCopies: decision.deletion?.relocatedCopies ?? 0,
    },
  });
}

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: "wait" });
  for (const collection of (await overview(page)).collections) {
    const response = await retireViaApi(page, await detail(page, collection.collectionId));
    expect(response.ok(), await response.text()).toBe(true);
  }
});

async function openCollection(page: Page, collectionId: string) {
  await page.goto(`/#collection/named/${collectionId}`);
  await expect(
    page.locator(`.collection-page[aria-labelledby="collection-named-${collectionId}-title"]`),
  ).toBeVisible();
}

async function navigateHash(page: Page, url: string) {
  const marker = await page.evaluate((nextUrl) => {
    const token = crypto.randomUUID();
    document.documentElement.dataset.retirementNavigationMarker = token;
    window.location.hash = new URL(nextUrl, window.location.href).hash;
    return token;
  }, url);
  const expectedHash = new URL(url, "http://127.0.0.1").hash;
  await expect.poll(() => new URL(page.url()).hash).toBe(expectedHash);
  await expect(page.locator("html")).toHaveAttribute("data-retirement-navigation-marker", marker);
}

function binderMenuTrigger(page: Page) {
  return page
    .locator(".collection-page:not(.collection-overview):visible .collection-title-row")
    .getByRole("button", { name: /options$/i });
}

async function openDeleteMenu(page: Page) {
  await binderMenuTrigger(page).click();
  // Delete stays aria-disabled until the lifecycle read resolves; Playwright does not wait on aria-disabled.
  await expect(page.getByRole("button", { name: /^Delete$/ }).first()).toHaveAttribute("aria-disabled", "false");
}

async function clickDelete(page: Page) {
  await openDeleteMenu(page);
  await page
    .getByRole("button", { name: /^Delete$/ })
    .first()
    .click();
}

function deleteDialog(page: Page) {
  return page.getByRole("dialog", { name: /delete|retir/i }).last();
}

function confirmDelete(page: Page) {
  return deleteDialog(page).getByRole("button", { name: /^(?:Delete|Delete collection|Confirm delete)$/i });
}

test("lifecycle exposes Every Card and every ordinary binder as deletable", async ({ page }) => {
  const authored = await fixture(page);
  const primary = await lifecycle(page, authored.ids.main);
  expect(primary).toMatchObject({ canDelete: true, reason: null });
  await openCollection(page, authored.ids.main);
  await openDeleteMenu(page);
  const removed = await retireViaApi(page, await detail(page, authored.ids.main));
  expect(removed.status(), await removed.text()).toBe(200);
  const eligible = await lifecycle(page, authored.ids.alpha);
  expect(eligible).toMatchObject({
    collectionId: authored.ids.alpha,
    displayName: "Alpha",
    canDelete: true,
    reason: null,
  });
  await openCollection(page, authored.ids.alpha);
  await openDeleteMenu(page);
});

test("the overview box menu offers Delete for every binder and opens the same confirmation", async ({ page }) => {
  const authored = await fixture(page);
  let writes = 0;
  page.on("request", (request) => {
    if (request.method() !== "GET") writes += 1;
  });
  await page.goto("/#collection");
  for (const collectionId of [authored.ids.alpha, authored.ids.main]) {
    const row = page.locator(`[data-collection-id="${collectionId}"]`);
    await row.getByRole("button", { name: /options/i }).click();
    const item = page.getByRole("button", { name: /^Delete$/ }).first();
    await expect(item).toHaveAttribute("aria-disabled", "false");
    await item.click();
    const dialog = deleteDialog(page);
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText("All cards inside will be deleted.");
    await dialog.getByRole("button", { name: /^Cancel$/i }).click();
    await expect(dialog).toBeHidden();
  }
  expect(writes).toBe(0);

  // A failed lifecycle check must never enable Delete.
  await page.route(`**/api/collection/named/collections/${authored.ids.alpha}/lifecycle`, (route) =>
    route.fulfill({ status: 500, contentType: "application/json", body: '{"error":"boom"}' }),
  );
  await page
    .locator(`[data-collection-id="${authored.ids.alpha}"]`)
    .getByRole("button", { name: /options/i })
    .click();
  await expect(page.getByRole("button", { name: /^Delete$/ }).first()).toHaveAttribute("aria-disabled", "true");
  await page.unroute(`**/api/collection/named/collections/${authored.ids.alpha}/lifecycle`);
});

test("binder header keeps its actions in a ⋮ menu across from the name at 1280 and 390 @mobile", async ({ page }) => {
  const authored = await fixture(page);
  await page.goto("/#collection");
  const tile = page.locator(`[data-collection-id="${authored.ids.alpha}"]`);
  await tile.getByRole("button", { name: /options$/i }).click();
  const tileItems = await page
    .locator(`[data-collection-id="${authored.ids.alpha}"] .binder-box-menu__panel`)
    .getByRole("button")
    .allTextContents();
  expect(tileItems).toEqual(["Edit", "Export", "Merge with", "Merge cards", "Reset paid prices", "Delete"]);
  await page.keyboard.press("Escape");

  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await openCollection(page, authored.ids.alpha);
    await expect(page.getByText("⌫", { exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: /^Delete collection/i })).toHaveCount(0);

    const scoped = page.locator(".collection-page:not(.collection-overview):visible");
    const trigger = binderMenuTrigger(page);
    await expect(trigger).toHaveAccessibleName("Alpha options");
    const rowBox = await scoped.locator(".collection-title-row").boundingBox();
    const titleBox = await scoped.locator(".collection-detail-title").boundingBox();
    const triggerBox = await trigger.boundingBox();
    expect(rowBox && titleBox && triggerBox).toBeTruthy();
    // Top right of the binder header, on the name's row: the trigger shares the
    // title's vertical band and ends flush with the row's right edge.
    const triggerCentre = triggerBox!.y + triggerBox!.height / 2;
    expect(triggerCentre).toBeGreaterThan(titleBox!.y);
    expect(triggerCentre).toBeLessThan(titleBox!.y + titleBox!.height);
    expect(triggerBox!.x + triggerBox!.width).toBeCloseTo(rowBox!.x + rowBox!.width, 1);
    expect(triggerBox!.x + triggerBox!.width).toBeLessThanOrEqual(width);

    await trigger.click();
    const panel = scoped.locator(".binder-box-menu__panel");
    await expect(panel).toBeVisible();
    // The open binder adds the foil switch to the tile's items.
    expect(await panel.getByRole("button").allTextContents()).toEqual([
      ...tileItems.slice(0, -1),
      "Hide foil effect",
      "Delete",
    ]);
    // The header's serif title font must not leak into the menu (tile menu text is the 16px base).
    const itemFont = await panel
      .getByRole("button")
      .first()
      .evaluate((item) => [getComputedStyle(item).fontFamily, getComputedStyle(item).fontSize]);
    expect(itemFont[0]).not.toMatch(/Georgia/i);
    expect(itemFont[1]).toBe("16px");

    // Escape closes the menu and returns focus to its trigger.
    await page.keyboard.press("Escape");
    await expect(panel).toHaveCount(0);
    await expect(trigger).toBeFocused();

    // Edit opens the same binder dialog as the tile's Edit; Escape returns focus to the trigger.
    await trigger.click();
    await panel.getByRole("button", { name: "Edit" }).click();
    const edit = page.getByRole("dialog", { name: "Edit binder" });
    await expect(edit).toBeVisible();
    await expect(edit.getByRole("textbox").first()).toHaveValue("Alpha");
    await page.keyboard.press("Escape");
    await expect(edit).toBeHidden();
    await expect(trigger).toBeFocused();

    // Delete stays enabled through the shared menu and opens the existing
    // confirmation; Cancel returns focus to the trigger.
    await trigger.click();
    const deleteItem = panel.getByRole("button", { name: "Delete" });
    await expect(deleteItem).toHaveAttribute("aria-disabled", "false");
    // The open menu must win hit-testing over the sticky collection controls (#484).
    expect(
      await deleteItem.evaluate((item) => {
        const box = item.getBoundingClientRect();
        const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
        return hit === item || item.contains(hit);
      }),
    ).toBe(true);
    const axe = await new AxeBuilder({ page }).include(".collection-detail-header").analyze();
    expect(axe.violations.filter(({ impact }) => impact === "serious" || impact === "critical")).toEqual([]);
    await panel.getByRole("button", { name: "Delete" }).click();
    const dialog = deleteDialog(page);
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText("Delete “Alpha”?");
    await dialog.getByRole("button", { name: /^Cancel$/i }).click();
    await expect(dialog).toBeHidden();
    await expect(trigger).toBeFocused();

    // Scrolled under the sticky topbar, the menu must lose hit-testing to it (#484).
    const scrollHit = await trigger.evaluate((element, barSelector) => {
      const bar = document.querySelector<HTMLElement>(barSelector);
      if (!bar) throw new Error("topbar not found");
      // Two cards can fit on one screen; the page must be tall enough to scroll.
      document.body.style.minHeight = "200vh";
      const before = element.getBoundingClientRect();
      window.scrollBy({
        top: before.top + before.height / 2 - bar.getBoundingClientRect().height / 2,
        behavior: "instant",
      });
      const moved = element.getBoundingClientRect();
      const barBox = bar.getBoundingClientRect();
      const x = moved.left + moved.width / 2;
      const y = moved.top + moved.height / 2;
      const hit = document.elementFromPoint(x, y);
      return {
        underTopbar: y >= barBox.top && y <= barBox.bottom,
        topbarWon: hit !== null && bar.contains(hit),
        triggerWon: hit === element || element.contains(hit),
      };
    }, ".topbar");
    expect(scrollHit.underTopbar).toBe(true);
    expect(scrollHit.topbarWon).toBe(true);
    expect(scrollHit.triggerWon).toBe(false);
  }
});

test("binder header Edit saves a rename, closes when the screen is left, and Export reports a failure", async ({
  page,
}) => {
  const authored = await fixture(page);
  // Load the overview first so it is retained with the old name; only the rename callbacks can update it.
  await page.goto("/#collection");
  await expect(page.locator(`[data-collection-id="${authored.ids.alpha}"]`)).toContainText("Alpha");
  await navigateHash(page, `/#collection/named/${authored.ids.alpha}`);
  const trigger = binderMenuTrigger(page);
  const scoped = page.locator(".collection-page:not(.collection-overview):visible");

  // Save: the header title and the retained overview tile both take the new name.
  await trigger.click();
  await scoped.locator(".binder-box-menu__panel").getByRole("button", { name: "Edit" }).click();
  const edit = page.getByRole("dialog", { name: "Edit binder" });
  await edit.getByRole("textbox").first().fill("Alpha Prime");
  await edit.getByRole("button", { name: "Save", exact: true }).click();
  await expect(edit).toBeHidden();
  await expect(scoped.locator(".collection-detail-title")).toHaveText("Alpha Prime");
  await expect(trigger).toBeFocused();

  // Leaving the screen with the dialog open closes it; the retained screen keeps no modal or scroll lock.
  await trigger.click();
  await scoped.locator(".binder-box-menu__panel").getByRole("button", { name: "Edit" }).click();
  await expect(edit).toBeVisible();
  await navigateHash(page, "/#collection");
  await expect(page.getByRole("dialog", { name: "Edit binder" })).toHaveCount(0);
  expect(await page.evaluate(() => document.body.style.overflow)).not.toBe("hidden");
  await expect(page.locator(`[data-collection-id="${authored.ids.alpha}"]`)).toContainText("Alpha Prime");

  // Export failure surfaces as the shared bottom-right toast on the binder screen.
  await page.route(`**/api/collection/named/collections/${authored.ids.alpha}/export.csv*`, (route) =>
    route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "boom" }) }),
  );
  await openCollection(page, authored.ids.alpha);
  await trigger.click();
  await scoped.locator(".binder-box-menu__panel").getByRole("button", { name: "Export" }).click();
  const exportToast = scoped.locator(".deck-message");
  await expect(exportToast).toHaveAttribute("role", "alert");
  await expect(exportToast).toContainText("Export failed");
  await exportToast.getByRole("button", { name: "Dismiss" }).click();
  await expect(exportToast).toHaveCount(0);

  // An export still in flight when the screen is left is aborted: no download and no late notice.
  await page.unroute(`**/api/collection/named/collections/${authored.ids.alpha}/export.csv*`);
  let releaseExport!: () => void;
  const exportHeld = new Promise<void>((resolve) => (releaseExport = resolve));
  await page.route(`**/api/collection/named/collections/${authored.ids.alpha}/export.csv*`, async (route) => {
    await exportHeld;
    await route.fulfill({ status: 200, contentType: "text/csv", body: "Name\n" }).catch(() => undefined);
  });
  const downloads: string[] = [];
  page.on("download", (download) => downloads.push(download.suggestedFilename()));
  await openCollection(page, authored.ids.alpha);
  const exportRequest = page.waitForRequest(`**/api/collection/named/collections/${authored.ids.alpha}/export.csv*`);
  await trigger.click();
  await scoped.locator(".binder-box-menu__panel").getByRole("button", { name: "Export" }).click();
  const request = await exportRequest;
  // Leaving must abort the fetch itself: the browser reports the request as failed, with no timing guess.
  const aborted = page.waitForEvent("requestfailed", (failed) => failed === request);
  await navigateHash(page, "/#collection");
  expect((await aborted).failure()?.errorText).toMatch(/abort/i);
  releaseExport();
  await navigateHash(page, `/#collection/named/${authored.ids.alpha}`);
  expect(downloads).toEqual([]);
  await expect(scoped.getByText(/Downloaded .* CSV/)).toHaveCount(0);
});

test("binder header ⋮ follows the tile rule when the lifecycle cannot confirm Delete", async ({ page }) => {
  const authored = await fixture(page);
  const pattern = `**/api/collection/named/collections/${authored.ids.alpha}/lifecycle`;
  await page.route(pattern, (route) =>
    route.fulfill({ status: 500, contentType: "application/json", body: '{"error":"boom"}' }),
  );
  await openCollection(page, authored.ids.alpha);
  const trigger = binderMenuTrigger(page);
  await expect(trigger).toBeVisible();
  await trigger.click();
  await expect(page.getByRole("button", { name: /^Delete$/ }).first()).toHaveAttribute("aria-disabled", "true");
  await expect(page.locator(".binder-box-menu__note")).toContainText(
    "Could not check whether this binder can be deleted.",
  );
  await page.unroute(pattern);
});

test("Delete confirmation Cancel and Escape perform no write and return focus", async ({ page }) => {
  const authored = await fixture(page);
  const before = await detail(page, authored.ids.alpha);
  let retirePosts = 0;
  page.on("request", (request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname.endsWith("/delete")) retirePosts += 1;
  });

  await openCollection(page, authored.ids.alpha);
  await clickDelete(page);
  let dialog = deleteDialog(page);
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText("Delete “Alpha”?");
  await expect(dialog).toContainText("All cards inside will be deleted.");
  await dialog.getByRole("button", { name: /^Cancel$/i }).click();
  await expect(dialog).toBeHidden();
  await expect(binderMenuTrigger(page)).toBeFocused();
  expect(retirePosts).toBe(0);

  await clickDelete(page);
  dialog = deleteDialog(page);
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(binderMenuTrigger(page)).toBeFocused();
  expect(retirePosts).toBe(0);
  expect(await detail(page, authored.ids.alpha)).toMatchObject({
    activeSnapshotId: before.activeSnapshotId,
    totalQuantity: before.totalQuantity,
  });
  await expect(page.getByRole("button", { name: /^Undo/i })).toHaveCount(0);
});

test("Delete removes the binder everywhere and leaves no Undo notice", async ({ page }) => {
  const authored = await fixture(page);
  const physicalBefore = await (await page.request.get("/api/physical/locations")).json();
  expect(physicalBefore.locations.some((row: { id: string }) => row.id === authored.ids.alpha)).toBe(true);

  await openCollection(page, authored.ids.alpha);
  await page.evaluate(
    (id) =>
      window.localStorage.setItem(
        `mtg-tool.binder-presentation.${id}`,
        JSON.stringify({ color: "#03A9F4", image: null }),
      ),
    authored.ids.alpha,
  );
  const retireResponse = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname === `/api/collection/named/collections/${authored.ids.alpha}/delete`,
  );
  await clickDelete(page);
  await confirmDelete(page).click();
  const retired = await retireResponse;
  expect(retired.status(), await retired.text()).toBe(200);
  await expect(deleteDialog(page)).toBeHidden();
  await expect.poll(() => new URL(page.url()).hash).toBe("#collection");
  await expect(page.getByRole("button", { name: /^Undo/i })).toHaveCount(0);
  await expect(page.getByRole("status").filter({ hasText: /Undo|retired/i })).toHaveCount(0);
  await expect
    .poll(() =>
      page.evaluate((id) => window.localStorage.getItem(`mtg-tool.binder-presentation.${id}`), authored.ids.alpha),
    )
    .toBeNull();

  expect((await overview(page)).collections.some((row) => row.collectionId === authored.ids.alpha)).toBe(false);
  expect((await page.request.get(`/api/collection/named/collections/${authored.ids.alpha}?limit=1`)).status()).toBe(
    404,
  );
  expect(
    (
      await page.request.get(
        `/api/collection/named/collections/${authored.ids.alpha}/export.csv?format=manabox-collection-csv`,
      )
    ).status(),
  ).toBe(404);
  expect((await page.request.get(`/api/collection/named/collections/${authored.ids.alpha}/export.txt`)).status()).toBe(
    404,
  );
  const physicalAfter = await (await page.request.get("/api/physical/locations")).json();
  expect(physicalAfter.locations.some((row: { id: string }) => row.id === authored.ids.alpha)).toBe(false);
  expect(
    physicalAfter.sourceHeads.some((row: { collectionId: string }) => row.collectionId === authored.ids.alpha),
  ).toBe(false);

  await page.goto("/#collection");
  await revealCollectionImport(page);
  await stageCollectionFile(page, "retirement-destinations.csv", authored.csvTwo);
  const destinations = await importedDestinationLabels(page);
  expect(destinations.some((label) => /^Alpha(?:, |$)/u.test(label))).toBe(false);
  await expect(page.getByRole("button", { name: /^Undo/i })).toHaveCount(0);
});

test("stale name and head conflicts keep confirmation open and never unguarded-delete", async ({ page }) => {
  const authored = await fixture(page);
  const original = await detail(page, authored.ids.alpha);
  await openCollection(page, authored.ids.alpha);
  let dialog = deleteDialog(page);
  await clickDelete(page);
  await expect(dialog).toBeVisible();

  await replaceCollection(page, authored.ids.alpha, original.totalQuantity === 5 ? authored.csvTwo : authored.csvFive);
  const replaced = await detail(page, authored.ids.alpha);
  expect(replaced.activeSnapshotId).not.toBe(original.activeSnapshotId);
  const staleHeadResponse = page.waitForResponse(
    (candidate) =>
      candidate.request().method() === "POST" &&
      new URL(candidate.url()).pathname === `/api/collection/named/collections/${authored.ids.alpha}/delete`,
  );
  await confirmDelete(page).click();
  const staleHead = await staleHeadResponse;
  expect(staleHead.status(), await staleHead.text()).toBe(409);
  expect((await staleHead.json()).code).toBe("named-collection-stale-head");
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("alert")).toBeVisible();
  await expect(page.getByRole("button", { name: /^Undo/i })).toHaveCount(0);
  await dialog.getByRole("button", { name: /^Cancel$/i }).click();
  await expect(dialog).toBeHidden();

  await renameCollection(page, authored.ids.alpha, "Alpha Renamed");
  await clickDelete(page);
  dialog = deleteDialog(page);
  await expect(dialog).toBeVisible();
  await renameCollection(page, authored.ids.alpha, "Alpha Renamed Again");
  const staleNameResponse = page.waitForResponse(
    (candidate) =>
      candidate.request().method() === "POST" &&
      new URL(candidate.url()).pathname === `/api/collection/named/collections/${authored.ids.alpha}/delete`,
  );
  await confirmDelete(page).click();
  const staleName = await staleNameResponse;
  expect(staleName.status(), await staleName.text()).toBe(409);
  expect((await staleName.json()).code).toBe("named-collection-name-stale");
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("alert")).toBeVisible();
  await expect(page.getByRole("button", { name: /^Undo/i })).toHaveCount(0);
  expect(await detail(page, authored.ids.alpha)).toMatchObject({ displayName: "Alpha Renamed Again" });
  await dialog.getByRole("button", { name: /^Cancel$/i }).click();
});

test("malformed or misdirected acknowledgement cannot publish optimistic success", async ({ page }) => {
  const authored = await fixture(page);
  const before = await detail(page, authored.ids.alpha);
  const pattern = `**/api/collection/named/collections/${authored.ids.alpha}/delete`;
  await page.route(pattern, async (route) => {
    if (route.request().method() !== "POST") return await route.continue();
    await route.fulfill({ status: 200, json: { state: "retired" } });
  });
  await openCollection(page, authored.ids.alpha);
  await clickDelete(page);
  await confirmDelete(page).click();
  await expect(deleteDialog(page)).toBeVisible();
  await expect(deleteDialog(page).getByRole("alert")).toBeVisible();
  await expect(page.getByRole("button", { name: /^Undo/i })).toHaveCount(0);
  expect((await overview(page)).collections.some((row) => row.collectionId === authored.ids.alpha)).toBe(true);
  expect(await detail(page, authored.ids.alpha)).toMatchObject({
    activeSnapshotId: before.activeSnapshotId,
    totalQuantity: before.totalQuantity,
  });
  await deleteDialog(page)
    .getByRole("button", { name: /^Cancel$/i })
    .click();
  await page.unroute(pattern);

  await page.route(pattern, async (route) => {
    if (route.request().method() !== "POST") return await route.continue();
    await route.fulfill({
      status: 200,
      json: {
        state: "retired",
        collectionId: authored.ids.bravo,
        displayName: "Alpha",
        retiredAt: new Date().toISOString(),
      },
    });
  });
  await clickDelete(page);
  await confirmDelete(page).click();
  await expect(deleteDialog(page)).toBeVisible();
  await expect(deleteDialog(page).getByRole("alert")).toBeVisible();
  await expect(page.getByRole("button", { name: /^Undo/i })).toHaveCount(0);
  const after = await overview(page);
  expect(after.collections.some((row) => row.collectionId === authored.ids.alpha)).toBe(true);
  expect(after.collections.some((row) => row.collectionId === authored.ids.bravo)).toBe(true);
  expect(await detail(page, authored.ids.alpha)).toMatchObject({
    activeSnapshotId: before.activeSnapshotId,
    totalQuantity: before.totalQuantity,
  });
  await page.unroute(pattern);
});

test("a late acknowledgement after close or navigation cannot steal the route or duplicate the overview", async ({
  page,
}) => {
  const authored = await fixture(page);
  const pattern = `**/api/collection/named/collections/${authored.ids.alpha}/delete`;
  let release!: () => void;
  const requested = new Promise<void>((resolve) => {
    release = resolve;
  });
  let releaseResponse!: () => void;
  const responseGate = new Promise<void>((resolve) => {
    releaseResponse = resolve;
  });
  let retirePosts = 0;
  await page.route(pattern, async (route) => {
    if (route.request().method() !== "POST") return await route.continue();
    retirePosts += 1;
    const committedResponse = await route.fetch();
    release();
    await responseGate;
    await route.fulfill({ response: committedResponse });
  });
  await openCollection(page, authored.ids.alpha);
  await clickDelete(page);
  await confirmDelete(page).click();
  await requested;
  await navigateHash(page, "/#decks");
  await expect(page.getByRole("link", { name: "Decks" })).toBeVisible();
  const committedPromise = page.waitForResponse(
    (response) => response.request().method() === "POST" && new URL(response.url()).pathname.endsWith("/delete"),
  );
  releaseResponse();
  const committed = await committedPromise;
  expect(committed.status(), await committed.text()).toBe(200);
  await expect.poll(() => new URL(page.url()).hash).toBe("#decks");
  expect(retirePosts).toBe(1);
  await navigateHash(page, "/#collection");
  await expect(page.getByRole("button", { name: /^Undo/i })).toHaveCount(0);
  const after = await overview(page);
  expect(after.collections.filter((row) => row.collectionId === authored.ids.alpha)).toHaveLength(0);
  await page.unroute(pattern);
});

test("delete modal fits and traps keyboard focus at 320 and 390 @mobile", async ({ page }, testInfo) => {
  const authored = await fixture(page);
  for (const width of [320, 390]) {
    await page.setViewportSize({ width, height: 740 });
    await openCollection(page, authored.ids.alpha);
    await clickDelete(page);
    const dialog = deleteDialog(page);
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText("All cards inside will be deleted.");
    const box = await dialog.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(width + 0.5);
    expect(box!.y).toBeGreaterThanOrEqual(0);
    expect(box!.y + box!.height).toBeLessThanOrEqual(740 + 0.5);
    expect(await dialog.evaluate((element) => element.contains(document.activeElement))).toBe(true);
    for (let index = 0; index < 8; index += 1) {
      await page.keyboard.press("Tab");
      expect(await dialog.evaluate((element) => element.contains(document.activeElement))).toBe(true);
    }
    await page.screenshot({
      path: testInfo.outputPath(`binder-delete-${width}.png`),
      fullPage: true,
    });
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(binderMenuTrigger(page)).toBeFocused();
  }
});

test("New Binder creates an empty deletable binder with a stored accent colour", async ({ page }) => {
  await page.goto("/#collection");
  const button = page.getByRole("button", { name: "New Binder" }).first();
  await expect(button).toBeVisible();
  await button.click();
  const dialog = page.getByRole("dialog", { name: "New binder" });
  await expect(dialog).toBeVisible();
  const name = `New Binder ${randomUUID().slice(0, 8)}`;
  await dialog.getByLabel("Name").fill(name);
  await dialog.getByRole("button", { name: /^Color:/ }).click();
  await dialog.getByRole("dialog", { name: "Color" }).getByRole("button", { name: "Light blue" }).click();
  const createResponse = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname === "/api/collection/named/collections",
  );
  await dialog.getByRole("button", { name: /^Create$/ }).click();
  const created = await createResponse;
  expect(created.status(), await created.text()).toBe(200);
  const body = (await created.json()) as {
    collectionId: string;
    displayName: string;
    accentColor: string | null;
  };
  expect(body.displayName).toBe(name);
  expect(body.accentColor).toBe("#03A9F4");
  // Create stays on the Collections binder list, like ManaBox.
  await expect.poll(() => new URL(page.url()).hash).toBe("#collection");
  const tile = page.locator(`[data-collection-id="${body.collectionId}"]`);
  await expect(tile.getByRole("heading", { name, exact: true })).toBeVisible();
  await expect(tile.locator(".collection-overview-summary")).toContainText("0 Cards");
  expect(
    await page.evaluate(
      (collectionId) => window.localStorage.getItem(`mtg-tool.binder-presentation.${collectionId}`),
      body.collectionId,
    ),
  ).toBeNull();
  const decision = await lifecycle(page, body.collectionId);
  expect(decision).toMatchObject({ canDelete: true, reason: null });
  expect(await detail(page, body.collectionId)).toMatchObject({ totalQuantity: 0, accentColor: "#03A9F4" });
});

test("deleting every binder shows the centred No Results empty state", async ({ page }) => {
  const authored = await fixture(page);
  const collections = (await overview(page)).collections;
  for (const row of collections) {
    const current = await detail(page, row.collectionId);
    const response = await retireViaApi(page, current);
    expect(response.status(), await response.text()).toBe(200);
  }
  expect((await overview(page)).collections).toHaveLength(0);
  await page.goto("/#collection");
  await expect(page.getByRole("heading", { name: "No binders yet" })).toBeVisible();
  await expect(page.getByRole("button", { name: /^Undo/i })).toHaveCount(0);
  expect(authored.ids.alpha).toBeTruthy();
});

async function replaceCollection(page: Page, collectionId: string, csv: string) {
  const headers = await writeHeaders(page.request);
  const previewResponse = await page.request.post("/api/collection/named/import/preview", {
    headers,
    data: { csv, destination: { kind: "existing", collectionId } },
  });
  expect(previewResponse.ok(), await previewResponse.text()).toBeTruthy();
  const review = (await previewResponse.json()) as Record<string, unknown> & {
    preview: { contentSha256: string; sourceContentSha256: string };
  };
  const applyResponse = await page.request.post("/api/collection/named/import/apply", {
    headers,
    data: {
      csv,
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
}

async function renameCollection(page: Page, collectionId: string, displayName: string) {
  const current = await detail(page, collectionId);
  const response = await page.request.patch(`/api/collection/named/collections/${collectionId}`, {
    headers: await writeHeaders(page.request),
    data: { displayName, expectedDisplayName: current.displayName },
  });
  expect(response.ok(), await response.text()).toBeTruthy();
}

test("duplicate card merge confirms once and applies the unchanged preview @mobile", async ({ page }) => {
  const { ids } = await fixture(page);
  const preview = {
    collectionId: ids.alpha,
    displayName: "Alpha",
    review: {
      expectedActiveSnapshotId: "60000000-0000-4000-8000-000000000001",
      expectedGroupsHash: "a".repeat(64),
      expectedCatalogReview: {
        version: 1,
        storeId: "authored-store",
        generationId: "authored-generation",
        dependencySetId: "b".repeat(64),
        activationSequence: "1",
        referenceEpoch: "1",
        gateRevision: "0",
        sourceSnapshotId: "authored-catalog",
      },
    },
    groups: [
      {
        groupId: "c".repeat(32),
        lotCount: 2,
        quantity: 3,
        displayName: "Sol Ring",
        printingId: "70000000-0000-4000-8000-000000000001",
        finish: "nonfoil",
        condition: "near_mint",
        language: "en",
        purchasePriceAmount: "4.5",
        purchasePriceCurrency: "USD",
        acquiredAt: "2026-11-01T10:00:00.000Z",
        mergedProxyState: "false",
      },
      {
        groupId: "d".repeat(32),
        lotCount: 2,
        quantity: 2,
        displayName: "Arcane Signet",
        printingId: "70000000-0000-4000-8000-000000000002",
        finish: "foil",
        condition: "near_mint",
        language: null,
        purchasePriceAmount: null,
        purchasePriceCurrency: null,
        acquiredAt: null,
        mergedProxyState: "unknown",
      },
    ],
  };
  let applied: unknown;
  let posts = 0;
  await page.route(`**/api/collection/named/collections/${ids.alpha}/merge-cards/preview`, (route) =>
    route.fulfill({ json: preview }),
  );
  await page.route(`**/api/collection/named/collections/${ids.alpha}/merge-cards/apply`, async (route) => {
    posts += 1;
    applied = route.request().postDataJSON();
    await route.fulfill({
      json: {
        collectionId: ids.alpha,
        snapshotId: "60000000-0000-4000-8000-000000000002",
        mergedGroups: 2,
        mergedCopies: 5,
      },
    });
  });

  await page.goto("/#collection");
  const tile = page.locator(`[data-collection-id="${ids.alpha}"]`);
  const trigger = tile.getByRole("button", { name: "Alpha options" });
  await trigger.click();
  await page.getByRole("button", { name: "Merge cards", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Merge cards" });
  await expect(dialog).toBeVisible();
  await expect(
    dialog.getByText(
      "This operation will merge eligible cards in “Alpha” that have the same properties. Copies with different purchase prices merge at their average price and keep the earliest acquisition date. Groups whose average price cannot be stored exactly stay separate. Misprinted, altered or signed copies are never merged.",
    ),
  ).toBeVisible();
  await expect(dialog.getByText("4 entries become 2 entries; 5 cards stay 5 cards.")).toBeVisible();
  const cancel = dialog.getByRole("button", { name: "Cancel" });
  const confirm = dialog.getByRole("button", { name: "OK" });
  await expect(cancel).toBeFocused();

  await page.setViewportSize({ width: 390, height: 844 });
  const box = await dialog.boundingBox();
  expect(box).not.toBeNull();
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width).toBeLessThanOrEqual(390);
  const axe = await new AxeBuilder({ page }).include("dialog[open]").analyze();
  expect(axe.violations.filter(({ impact }) => impact === "serious" || impact === "critical")).toEqual([]);

  await page.keyboard.press("Shift+Tab");
  await expect(confirm).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(cancel).toBeFocused();
  await confirm.click();
  await expect(dialog).toBeHidden();
  expect(posts).toBe(1);
  expect(applied).toEqual(preview.review);
  await expect(trigger).toBeFocused();
});

test("binder merge reviews the destination, cancels with focus, and publishes a confirmed move", async ({ page }) => {
  const { ids } = await fixture(page);
  const before = (await overview(page)).collections.reduce((quantity, binder) => quantity + binder.totalQuantity, 0);
  await page.goto("/#collection");
  const sourceTile = page.locator(`[data-collection-id="${ids.alpha}"]`);
  const tileTrigger = sourceTile.getByRole("button", { name: "Alpha options" });
  let writes = 0;
  page.on("request", (request) => {
    if (request.method() === "POST" && request.url().endsWith("/named/merge/apply")) writes++;
  });

  await tileTrigger.press("Enter");
  const mergeMenuAction = page.getByRole("button", { name: "Merge with", exact: true });
  // The menu/picker moves focus a frame after opening; wait for it before pressing Enter.
  await expect(
    page.getByRole("group", { name: "Alpha options" }).getByRole("button", { name: "Edit", exact: true }),
  ).toBeFocused();
  await mergeMenuAction.press("Enter");
  const picker = page.getByRole("dialog", { name: "Merge “Alpha” with" });
  await expect(picker.getByRole("searchbox", { name: "Search binders" })).toBeFocused();
  await expect(picker.getByRole("radio")).toHaveCount(3);
  await expect(picker.getByRole("radio", { name: /^Alpha,/u })).toHaveCount(0);
  await expect(picker.getByRole("button", { name: "New binder" })).toHaveCount(0);
  const pickerAxe = await new AxeBuilder({ page }).include("dialog[open]").analyze();
  expect(pickerAxe.violations.filter(({ impact }) => impact === "serious" || impact === "critical")).toEqual([]);
  await expect(picker.getByRole("radio", { name: "Manual, 0 cards" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(picker).toBeHidden();
  await expect(tileTrigger).toBeFocused();

  await tileTrigger.click();
  await mergeMenuAction.click();
  // The menu/picker moves focus a frame after opening; wait for it before pressing Enter.
  await expect(picker.getByRole("searchbox", { name: "Search binders" })).toBeFocused();
  await picker.getByRole("radio", { name: "Bravo, 2 cards" }).press("Enter");
  const confirmation = page.getByRole("dialog", { name: "Merge “Alpha” into “Bravo”?" });
  const cancel = confirmation.getByRole("button", { name: "Cancel" });
  const confirm = confirmation.getByRole("button", { name: "Merge", exact: true });
  await expect(confirmation.getByText(/Move 2 cards/u)).toBeVisible();
  await expect(cancel).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(confirm).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(cancel).toBeFocused();
  await cancel.press("Enter");
  await expect(confirmation).toBeHidden();
  await expect(tileTrigger).toBeFocused();
  await expect(sourceTile).toBeVisible();
  expect(writes).toBe(0);

  await sourceTile.getByRole("link", { name: "Alpha" }).click();
  await binderMenuTrigger(page).click();
  await mergeMenuAction.click();
  const receivedPreview = page.waitForResponse((response) => response.url().includes("/named/merge/preview?"));
  await picker.getByRole("radio", { name: "Bravo, 2 cards" }).click();
  const reviewed = await (await receivedPreview).json();
  await expect(confirmation).toBeVisible();
  const confirmationAxe = await new AxeBuilder({ page }).include("dialog[open]").analyze();
  expect(confirmationAxe.violations.filter(({ impact }) => impact === "serious" || impact === "critical")).toEqual([]);
  const applied = page.waitForResponse((response) => response.url().endsWith("/named/merge/apply"));
  await confirm.click();
  const response = await applied;
  expect(response.status(), await response.text()).toBe(200);
  expect(response.request().postDataJSON()).toEqual(reviewed);
  await expect(page).toHaveURL(/#collection$/u);
  await expect(confirmation).toBeHidden();
  await expect(sourceTile).toHaveCount(0);
  const destination = page.locator(`[data-collection-id="${ids.bravo}"]`);
  await expect(destination.getByText("4 Cards")).toBeVisible();
  await expect(destination.getByRole("link", { name: "Bravo" })).toBeFocused();
  expect(writes).toBe(1);
  expect((await detail(page, ids.bravo)).items.map(({ quantity }) => quantity)).toEqual([2, 2]);
  expect((await overview(page)).collections.reduce((quantity, binder) => quantity + binder.totalQuantity, 0)).toBe(
    before,
  );
});

test("binder merge keeps both binders after a stale review and offers refresh", async ({ page }) => {
  const { ids } = await fixture(page);
  await page.goto("/#collection");
  const sourceTile = page.locator(`[data-collection-id="${ids.alpha}"]`);
  const destination = page.locator(`[data-collection-id="${ids.bravo}"]`);
  const beforeSource = await detail(page, ids.alpha);
  const beforeDestination = await detail(page, ids.bravo);
  await sourceTile.getByRole("button", { name: "Alpha options" }).click();
  await page.getByRole("button", { name: "Merge with", exact: true }).click();
  await page.getByRole("radio", { name: "Bravo, 2 cards" }).click();
  const confirmation = page.getByRole("dialog", { name: "Merge “Alpha” into “Bravo”?" });
  await expect(confirmation).toBeVisible();
  await renameCollection(page, ids.bravo, "Renamed Bravo");
  const applied = page.waitForResponse((response) => response.url().endsWith("/named/merge/apply"));
  await confirmation.getByRole("button", { name: "Merge", exact: true }).click();
  expect((await applied).status()).toBe(409);
  const problem = page.getByRole("dialog", { name: "Merge “Alpha” with" });
  await expect(problem.getByRole("alert")).toContainText("Refresh collections and review the merge again");
  await expect(sourceTile.getByText("2 Cards")).toBeVisible();
  await expect(destination.locator("a")).toContainText("Bravo");
  await expect(destination.getByText("2 Cards")).toBeVisible();
  expect(await detail(page, ids.alpha)).toEqual(beforeSource);
  expect(await detail(page, ids.bravo)).toEqual({ ...beforeDestination, displayName: "Renamed Bravo" });
  await problem.getByRole("button", { name: "Refresh collections" }).click();
  await expect(problem).toBeHidden();
  await expect(destination.getByRole("link", { name: "Renamed Bravo" })).toBeVisible();
  await expect(sourceTile.getByRole("button", { name: "Alpha options" })).toBeFocused();
});

// A light scan is the hard case for the plain glyph: no filled circle may sit
// behind it, and its text shadow must carry the contrast.
const LIGHT_CARD =
  '<svg xmlns="http://www.w3.org/2000/svg" width="488" height="680"><rect width="488" height="680" fill="#f5f0d8"/></svg>';

test("binder dialog card viewer arrows are plain glyphs with card-view labels and hit area @mobile", async ({
  page,
}) => {
  await page.route("**/api/images/**", (route) => route.fulfill({ contentType: "image/svg+xml", body: LIGHT_CARD }));
  const csv =
    "quantity,scryfall_id,finish\n1,50000000-0000-4000-8000-000000000001,nonfoil\n1,50000000-0000-4000-8000-000000000002,nonfoil\n";
  const headers = await writeHeaders(page.request);
  const preview = await page.request.post("/api/collection/named/import/preview", {
    headers,
    data: { csv, destination: { kind: "new", name: "Viewer arrows" } },
  });
  expect(preview.ok(), await preview.text()).toBe(true);
  const review = await preview.json();
  const applied = await page.request.post("/api/collection/named/import/apply", {
    headers,
    data: {
      csv,
      destination: review.destination,
      contentSha256: review.preview.contentSha256,
      sourceContentSha256: review.preview.sourceContentSha256,
      destinationReviewFingerprint: review.destinationReviewFingerprint,
      expectedActiveSnapshotId: review.expectedActiveSnapshotId,
      expectedCatalogReview: review.expectedCatalogReview,
      acknowledgeWarnings: true,
    },
  });
  expect(applied.ok(), await applied.text()).toBe(true);
  await openCollection(page, review.destination.proposedCollectionId as string);
  await expect(page.locator(".collection-card")).toHaveCount(2);
  await page.locator(".collection-card-image, .collection-card-placeholder").first().click();
  const viewer = page.locator("dialog.card-view");
  await expect(viewer).toBeVisible();

  const previous = viewer.getByRole("button", { name: "Previous card" });
  const next = viewer.getByRole("button", { name: "Next card" });
  await expect(previous).toHaveAttribute("aria-label", "Previous card");
  await expect(next).toHaveAttribute("aria-label", "Next card");

  const read = (arrow: Locator) =>
    arrow.evaluate((element) => {
      const style = getComputedStyle(element);
      const box = element.getBoundingClientRect();
      return {
        background: style.backgroundColor,
        border: style.borderTopWidth,
        radius: style.borderRadius,
        blur: style.backdropFilter,
        color: style.color,
        outline: style.outlineStyle,
        outlineWidth: style.outlineWidth,
        width: box.width,
        height: box.height,
      };
    });

  const normal = await read(previous);
  expect(normal.background, "normal background").toBe("rgba(0, 0, 0, 0)");
  expect(normal.border, "normal border width").toBe("0px");
  expect(normal.radius, "normal radius").toBe("10px");
  expect(normal.blur, "normal backdrop blur").toBe("none");
  expect(normal.width).toBe(48);
  expect(normal.height).toBe(96);

  await previous.hover();
  const hovered = await read(previous);
  expect(hovered.color, "hover color changes").not.toBe(normal.color);
  expect(hovered.border, "hover border width").toBe("0px");

  await viewer.getByRole("button", { name: "Close card" }).focus();
  await page.keyboard.press("Tab");
  await expect(previous).toBeFocused();
  const focused = await read(previous);
  expect(focused.outline, "focus outline is visible").toBe("solid");
  expect(Number.parseFloat(focused.outlineWidth), "focus outline width").toBeGreaterThan(0);

  const nextNormal = await read(next);
  expect(nextNormal.background).toBe("rgba(0, 0, 0, 0)");
  expect(nextNormal.border).toBe("0px");
  expect(nextNormal.width).toBe(48);
  expect(nextNormal.height).toBe(96);
});
