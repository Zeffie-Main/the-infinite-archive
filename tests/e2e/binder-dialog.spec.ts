import { Buffer } from "node:buffer";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";

const COLLECTION_ID = "22222222-2222-4222-8222-222222222222";
const PRINTING_ID = "11111111-1111-4111-8111-111111111111";
const SVG_COVER =
  '<svg xmlns="http://www.w3.org/2000/svg" width="488" height="680"><rect width="488" height="680" fill="#4a7a5a"/><circle cx="244" cy="300" r="120" fill="#d3a951"/></svg>';
const CARD_IMAGE = `data:image/svg+xml;base64,${Buffer.from(SVG_COVER).toString("base64")}`;
// The picker stores the guarded local image route, not the provider URL.
const LOCAL_COVER = `/api/images/${PRINTING_ID}/-1/normal`;

const PALETTE_NAMES = [
  "Red",
  "Pink",
  "Purple",
  "Deep purple",
  "Indigo",
  "Blue",
  "Light blue",
  "Cyan",
  "Teal",
  "Green",
  "Light green",
  "Lime",
  "Yellow",
  "Amber",
  "Orange",
  "Deep orange",
  "Brown",
  "Grey",
  "Blue-grey",
  "Black",
  "White",
];

async function stubCardSearch(page: Page) {
  const groupPrintings: string[] = [];
  const searchQueries: string[] = [];
  let failImages = false;
  await page.route("**/api/images/**", (route) =>
    failImages ? route.abort() : route.fulfill({ contentType: "image/svg+xml", body: SVG_COVER }),
  );
  await page.route(/\/api\/cards\/search\?/u, async (route) => {
    const url = new URL(route.request().url());
    searchQueries.push(url.searchParams.get("q") ?? "");
    await route.fulfill({
      json: {
        query: url.searchParams.get("q") ?? "Sol",
        matches: [
          {
            oracleId: COLLECTION_ID,
            canonicalName: "Sol Ring",
            matchedName: "Sol Ring",
            matchKind: "primary",
            sourceSnapshotId: COLLECTION_ID,
            preview: {
              printingId: PRINTING_ID,
              faceIndex: -1,
              setCode: "TST",
              rarity: "uncommon",
              smallImage: false,
            },
          },
        ],
      },
    });
  });
  await page.route(/\/api\/cards\/directory\?/u, async (route) => {
    const url = new URL(route.request().url());
    groupPrintings.push(url.searchParams.get("groupPrintings") ?? "missing");
    await route.fulfill({
      json: {
        offset: 0,
        limit: 24,
        totalCards: 1,
        cards: [
          {
            oracleId: COLLECTION_ID,
            canonicalName: "Sol Ring",
            matchedName: "Sol Ring",
            matchKind: "primary",
            printingId: PRINTING_ID,
            setCode: "TST",
            imageUri: CARD_IMAGE,
            imageSize: "normal",
            imageFace: -1,
            smallImage: false,
          },
        ],
      },
    });
  });
  return { groupPrintings, searchQueries, setFailImages: (value: boolean) => (failImages = value) };
}

async function expectAxeClean(page: Page, selector: string) {
  const results = await new AxeBuilder({ page }).include(selector).analyze();
  expect(results.violations.filter(({ impact }) => impact === "serious" || impact === "critical")).toEqual([]);
}

function binderBox(page: Page, collectionId: string) {
  return page.locator(`[data-collection-id="${collectionId}"]`);
}

function expectCentred(
  box: { x: number; y: number; width: number; height: number } | null,
  viewport: { width: number; height: number },
) {
  expect(box).not.toBeNull();
  expect(Math.abs(box!.x + box!.width / 2 - viewport.width / 2), "horizontal centre").toBeLessThanOrEqual(2);
  expect(Math.abs(box!.y + box!.height / 2 - viewport.height / 2), "vertical centre").toBeLessThanOrEqual(2);
}

async function writeHeaders(page: Page, origin: string) {
  const health = (await (await page.request.get("/api/health")).json()) as { writeToken: string };
  return { Origin: origin, "x-mtg-tool-write-token": health.writeToken };
}

test("New binder: empty-name error, palette keyboard, image picker, create then edit and clear the cover @mobile", async ({
  page,
}) => {
  const { groupPrintings, searchQueries, setFailImages } = await stubCardSearch(page);
  await page.goto("/#collection");
  const newBinder = page.getByRole("button", { name: "New Binder" }).first();
  await expect(newBinder).toBeVisible();
  await newBinder.click();

  const dialog = page.getByRole("dialog", { name: "New binder" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByLabel("Name")).toBeFocused();

  let creates = 0;
  page.on("request", (request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname === "/api/collection/named/collections") {
      creates += 1;
    }
  });
  await dialog.getByRole("button", { name: /^Create$/ }).click();
  await expect(dialog.getByText("Can't be empty", { exact: true })).toBeVisible();
  await expect(dialog.getByLabel("Name")).toHaveAttribute("aria-invalid", "true");
  expect(creates, "an empty name never creates").toBe(0);
  const invalidName = await dialog.locator(".binder-dialog-name").evaluate((element) => {
    const label = getComputedStyle(element.querySelector("label")!);
    const input = getComputedStyle(element.querySelector("input")!);
    return { label: label.color, underline: input.borderBottomColor };
  });
  expect(invalidName.label).toBe("rgb(237, 131, 116)");
  expect(invalidName.underline).toBe("rgb(237, 131, 116)");

  const name = `Binder ${Date.now().toString(36)}`;
  await dialog.getByLabel("Name").fill(name);
  await expect(dialog.getByText("Can't be empty", { exact: true })).toHaveCount(0);

  const colorButton = dialog.getByRole("button", { name: /^Color:/ });
  await colorButton.click();
  const colorPanel = dialog.getByRole("dialog", { name: "Color" });
  await expect(colorPanel).toBeVisible();
  expect(
    await colorPanel.getByRole("button").evaluateAll((buttons) => buttons.map((b) => b.getAttribute("aria-label"))),
  ).toEqual(PALETTE_NAMES);
  await expect(colorPanel.getByRole("button", { name: "Red" })).toHaveAttribute("aria-pressed", "true");
  await expect(colorPanel.getByRole("button", { name: "Red" })).toBeFocused();
  expect(
    await colorPanel.getByRole("button", { name: "Red" }).evaluate((element) => getComputedStyle(element).boxShadow),
    "the selected swatch has a visible ring, not colour alone",
  ).not.toBe("none");
  for (let index = 0; index < 6; index += 1) await page.keyboard.press("ArrowRight");
  await expect(colorPanel.getByRole("button", { name: "Light blue" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(colorPanel).toHaveCount(0);
  await expect(colorButton).toHaveAttribute("aria-label", "Color: Light blue");
  await expect(colorButton.locator(".binder-dialog-color-dot")).toHaveCSS("background-color", "rgb(3, 169, 244)");
  await colorButton.click();
  await expect(colorPanel.getByRole("button", { name: "Light blue" })).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("Escape");
  await expect(colorPanel).toHaveCount(0);
  await expect(colorButton).toBeFocused();

  await dialog.getByRole("button", { name: "Image", exact: true }).click();
  const picker = page.getByRole("dialog", { name: "Choose binder cover art" });
  await expect(picker).toBeVisible();
  const pickerViewport = page.viewportSize()!;
  const pickerBox = await picker.boundingBox();
  expect(pickerBox).not.toBeNull();
  expect(pickerBox!.x).toBeGreaterThanOrEqual(0);
  expect(pickerBox!.x + pickerBox!.width).toBeLessThanOrEqual(pickerViewport.width + 0.5);
  expect(pickerBox!.y).toBeGreaterThanOrEqual(0);
  expect(pickerBox!.y + pickerBox!.height).toBeLessThanOrEqual(pickerViewport.height + 0.5);
  await expect(picker.getByText("No image", { exact: true })).toBeVisible();
  await expect(picker.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
  await expect(picker).toBeVisible();
  await picker.getByLabel("Search cards").fill("Sol");
  await expect(picker.getByRole("button", { name: "Sol Ring", exact: true })).toBeVisible();
  // The stub preview is normal-only, so the grid must request the scan the
  // image route can serve instead of a missing small thumbnail.
  await expect(picker.locator(".binder-image-card img")).toHaveAttribute("src", /\/normal$/);
  // The default picker uses the one-request card search; Versions opts into the
  // printing-resolved directory only when alternate printings are requested.
  expect(searchQueries.at(-1)).toBe("Sol");
  expect(groupPrintings).toEqual([]);
  const versionsSwitch = picker.getByRole("switch", { name: "Versions" });
  const versionsTrack = picker.locator(".binder-image-versions .deck-text-export-switch-track");
  await expect(versionsTrack).toHaveCount(1);
  // The app's one switch look, shared with the deck Collection toggle.
  expect(await versionsTrack.evaluate((element) => getComputedStyle(element).backgroundColor)).toBe("rgb(21, 21, 21)");
  await versionsSwitch.check();
  await expect(versionsSwitch).toHaveAttribute("aria-checked", "true");
  expect(await versionsTrack.evaluate((element) => getComputedStyle(element).backgroundColor)).toBe("rgb(52, 52, 52)");
  expect(await versionsTrack.evaluate((element) => getComputedStyle(element, "::before").backgroundColor)).toBe(
    "rgb(211, 169, 81)",
  );
  await expect(picker.getByLabel("Search cards")).toBeVisible();
  await expect.poll(() => groupPrintings.at(-1)).toBe("0");
  await picker.getByRole("button", { name: "Clear search" }).click();
  await expect(picker.getByText("Search cards to choose a cover.")).toBeVisible();
  await picker.getByLabel("Search cards").fill("Sol");
  await expect(picker.getByRole("button", { name: "Sol Ring", exact: true })).toBeVisible();
  await expect(picker.locator(".binder-image-card img")).toHaveAttribute("src", /\/normal$/);
  await picker.getByRole("button", { name: "Sol Ring", exact: true }).click();
  await expect(picker.getByRole("button", { name: "Sol Ring", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(picker.locator(".binder-image-card-check")).toHaveCount(1);
  await expectAxeClean(page, ".binder-image-picker");
  await expect(picker.getByRole("button", { name: "Save", exact: true })).toBeEnabled();
  await picker.getByRole("button", { name: "Save", exact: true }).click();
  await expect(picker).toHaveCount(0);
  const editImage = dialog.getByRole("button", { name: "Edit image" });
  await expect(editImage).toBeVisible();
  await expect(editImage.locator("img")).toHaveAttribute("src", LOCAL_COVER);

  await expectAxeClean(page, ".binder-dialog");
  const box = await dialog.boundingBox();
  const viewport = page.viewportSize()!;
  expect(box).not.toBeNull();
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width).toBeLessThanOrEqual(viewport.width + 0.5);
  expect(box!.y).toBeGreaterThanOrEqual(0);
  expect(box!.y + box!.height).toBeLessThanOrEqual(viewport.height + 0.5);
  const pageWidth = await page.evaluate(() => ({
    width: document.documentElement.clientWidth,
    scrollWidth: document.documentElement.scrollWidth,
  }));
  expect(pageWidth.scrollWidth).toBeLessThanOrEqual(pageWidth.width);

  const createResponse = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname === "/api/collection/named/collections",
  );
  await dialog.getByRole("button", { name: "Create", exact: true }).click();
  const created = await createResponse;
  expect(created.status(), await created.text()).toBe(200);
  const body = (await created.json()) as {
    collectionId: string;
    displayName: string;
    accentColor: string | null;
    coverImage: string | null;
  };
  expect(body.displayName).toBe(name);
  // The colour and cover were stored with the binder, not in this browser.
  expect(body.accentColor).toBe("#03A9F4");
  expect(body.coverImage).toBe(LOCAL_COVER);
  expect(
    await page.evaluate(
      (collectionId) => window.localStorage.getItem(`mtg-tool.binder-presentation.${collectionId}`),
      body.collectionId,
    ),
  ).toBeNull();
  // Create stays on the binder list, like ManaBox: the new 0-card tile is the
  // landing point, and the empty binder never opens by itself.
  await expect.poll(() => new URL(page.url()).hash).toBe("#collection");
  await expect(dialog).toHaveCount(0);
  const tile = binderBox(page, body.collectionId);
  await expect(tile.getByRole("heading", { name, exact: true })).toBeVisible();
  await expect(tile.locator(".collection-overview-summary")).toContainText("0 Cards");
  await expect(tile.locator("a")).toBeFocused();
  await expect(tile.locator(".collection-overview-cover")).toHaveAttribute("src", LOCAL_COVER);
  await expect(tile.locator(".collection-overview-entry")).toHaveCSS("border-left-color", "rgb(3, 169, 244)");

  // Clearing browser data cannot lose either choice.
  await page.evaluate(() => {
    window.localStorage.clear();
    window.localStorage.setItem("mtg-tool.build-tutorial.v1", "done");
  });
  await page.reload();
  await expect(tile.locator(".collection-overview-cover")).toHaveAttribute("src", LOCAL_COVER);
  await expect(tile.locator(".collection-overview-entry")).toHaveCSS("border-left-color", "rgb(3, 169, 244)");
  // The crop fills the whole tile (no bare strip at the bottom) and the text
  // clears the thick colour bar, at this viewport width.
  const entry = tile.locator(".collection-overview-entry");
  const [tileBox, coverBox, headingBox] = await Promise.all([
    entry.boundingBox(),
    tile.locator(".collection-overview-cover").boundingBox(),
    tile.getByRole("heading", { name, exact: true }).boundingBox(),
  ]);
  expect(coverBox!.y + coverBox!.height).toBeGreaterThanOrEqual(tileBox!.y + tileBox!.height - 1);
  expect(coverBox!.x + coverBox!.width).toBeGreaterThanOrEqual(tileBox!.x + tileBox!.width - 1);
  expect(headingBox!.x - tileBox!.x).toBeGreaterThanOrEqual(12 + 12);
  await expect(entry).toHaveCSS("border-left-width", "12px");

  // A failed cover load falls back to the plain colour tile, not a broken image.
  setFailImages(true);
  await page.reload();
  await expect(tile.getByRole("heading", { name, exact: true })).toBeVisible();
  await expect(tile.locator(".collection-overview-cover")).toHaveCount(0);
  await expect(tile.locator(".collection-overview-entry")).toHaveCSS("border-left-color", "rgb(3, 169, 244)");
  setFailImages(false);
  await page.reload();
  await expect(tile.locator(".collection-overview-cover")).toHaveAttribute("src", LOCAL_COVER);

  await tile.getByRole("button", { name: `${name} options` }).click();
  const menu = tile.locator(".binder-box-menu__panel");
  expect(await menu.getByRole("button").evaluateAll((buttons) => buttons.map((b) => b.textContent))).toEqual([
    "Edit",
    "Export",
    "Merge with",
    "Merge cards",
    "Reset paid prices",
    "Delete",
  ]);
  await menu.getByRole("button", { name: "Edit", exact: true }).click();
  const editDialog = page.getByRole("dialog", { name: "Edit binder" });
  await expect(editDialog).toBeVisible();
  await expect(editDialog.getByLabel("Name")).toHaveValue(name);
  await expect(editDialog.getByLabel("Name")).toBeFocused();
  await expect(editDialog.getByRole("button", { name: "Save", exact: true })).toBeVisible();

  const editedName = `${name} edited`;
  await editDialog.getByLabel("Name").fill(editedName);
  await editDialog.getByRole("button", { name: /^Color:/ }).click();
  await editDialog.getByRole("dialog", { name: "Color" }).getByRole("button", { name: "Green", exact: true }).click();
  await expectAxeClean(page, ".binder-dialog");
  await editDialog.getByRole("button", { name: "Edit image" }).click();
  const editPicker = page.getByRole("dialog", { name: "Choose binder cover art" });
  await expect(editPicker.locator(".binder-image-preview-art")).toHaveAttribute("src", LOCAL_COVER);
  await editPicker.getByRole("button", { name: "Clear image" }).click();
  await expect(editPicker.getByText("No image", { exact: true })).toBeVisible();
  await editPicker.getByRole("button", { name: "Save", exact: true }).click();
  await expect(editPicker).toHaveCount(0);
  await expect(editDialog.getByRole("button", { name: "Image", exact: true })).toBeVisible();

  const renameResponse = page.waitForResponse(
    (response) =>
      response.request().method() === "PATCH" &&
      new URL(response.url()).pathname === `/api/collection/named/collections/${body.collectionId}`,
  );
  await editDialog.getByRole("button", { name: "Save", exact: true }).click();
  const renamed = await renameResponse;
  expect(renamed.status(), await renamed.text()).toBe(200);
  await expect(editDialog).toHaveCount(0);
  await expect(tile.getByRole("heading", { name: editedName, exact: true })).toBeVisible();
  await expect(tile.locator(".collection-overview-cover")).toHaveCount(0);
  await expect(tile.locator(".collection-overview-entry")).toHaveCSS("border-left-color", "rgb(76, 175, 80)");
  await page.evaluate(() => {
    window.localStorage.clear();
    window.localStorage.setItem("mtg-tool.build-tutorial.v1", "done");
  });
  await page.reload();
  await expect(tile.getByRole("heading", { name: editedName, exact: true })).toBeVisible();
  await expect(tile.locator(".collection-overview-cover")).toHaveCount(0);
  await expect(tile.locator(".collection-overview-entry")).toHaveCSS("border-left-color", "rgb(76, 175, 80)");

  await tile.getByRole("button", { name: `${editedName} options` }).click();
  await page.getByRole("button", { name: "Delete", exact: true }).click();
  const deleteDialog = page.getByRole("dialog", { name: `Delete “${editedName}”?` });
  await expect(deleteDialog).toContainText("All cards inside will be deleted.");
  await expect(deleteDialog.getByRole("button", { name: "Cancel", exact: true })).toBeVisible();
  await expect(deleteDialog.getByRole("button", { name: "Delete", exact: true })).toBeVisible();
  await deleteDialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(deleteDialog).toHaveCount(0);
});

test("binder menu and dialog keep keyboard focus and Escape returns to the opener", async ({ page }) => {
  await page.goto("/#collection");
  const name = `Keyboard ${Date.now().toString(36)}`;
  const created = await page.request.post("/api/collection/named/collections", {
    headers: await writeHeaders(page, new URL(page.url()).origin),
    data: { displayName: name },
  });
  expect(created.ok(), await created.text()).toBeTruthy();
  const { collectionId } = (await created.json()) as { collectionId: string };
  await page.reload();
  const newBinder = page.getByRole("button", { name: "New Binder" }).first();
  await newBinder.focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "New binder" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByLabel("Name")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(newBinder).toBeFocused();

  const tile = binderBox(page, collectionId);
  const trigger = tile.getByRole("button", { name: `${name} options` });
  await trigger.focus();
  await page.keyboard.press("Enter");
  const editItem = tile.getByRole("button", { name: "Edit", exact: true });
  await expect(editItem).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(editItem).toHaveCount(0);
  await expect(trigger).toBeFocused();

  await page.keyboard.press("Enter");
  await expect(editItem).toBeFocused();
  await page.keyboard.press("Enter");
  const editDialog = page.getByRole("dialog", { name: "Edit binder" });
  await expect(editDialog).toBeVisible();
  await expect(editDialog.getByLabel("Name")).toHaveValue(name);
  await expect(editDialog.getByLabel("Name")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(editDialog).toHaveCount(0);
  await expect(trigger).toBeFocused();
});

test("moves a browser-local colour and cover into the binder exactly once", async ({ page }) => {
  await page.route("**/api/images/**", (route) => route.fulfill({ contentType: "image/svg+xml", body: SVG_COVER }));
  await page.goto("/#collection");
  // Let the first overview read settle before staging a browser-local value;
  // an in-flight read would carry it over before this test's listener exists.
  await expect(
    page
      .getByRole("heading", { name: "No binders yet" })
      .or(page.getByRole("region", { name: "Collections", exact: true })),
  ).toBeVisible();
  const headers = await writeHeaders(page, new URL(page.url()).origin);
  const name = `Carried ${Date.now().toString(36)}`;
  const created = await page.request.post("/api/collection/named/collections", {
    headers,
    data: { displayName: name },
  });
  expect(created.ok(), await created.text()).toBeTruthy();
  const { collectionId } = (await created.json()) as { collectionId: string };
  await page.evaluate(
    ([id, cover]) =>
      window.localStorage.setItem(
        `mtg-tool.binder-presentation.${id}`,
        JSON.stringify({ color: "#03A9F4", image: cover }),
      ),
    [collectionId, LOCAL_COVER],
  );
  const patches: string[] = [];
  page.on("request", (request) => {
    if (
      request.method() === "PATCH" &&
      new URL(request.url()).pathname === `/api/collection/named/collections/${collectionId}`
    )
      patches.push(request.url());
  });
  const carried = page.waitForResponse(
    (response) =>
      response.request().method() === "PATCH" &&
      new URL(response.url()).pathname === `/api/collection/named/collections/${collectionId}`,
  );
  await page.reload();
  expect((await carried).status()).toBe(200);
  expect(patches, "the carry-over writes exactly once").toHaveLength(1);
  const tile = binderBox(page, collectionId);
  await expect(tile.getByRole("heading", { name, exact: true })).toBeVisible();
  await expect(tile.locator(".collection-overview-cover")).toHaveAttribute("src", LOCAL_COVER);
  await expect(tile.locator(".collection-overview-entry")).toHaveCSS("border-left-color", "rgb(3, 169, 244)");
  expect(
    await page.evaluate((id) => window.localStorage.getItem(`mtg-tool.binder-presentation.${id}`), collectionId),
  ).toBeNull();

  // The carried value survives clearing browser data.
  await page.evaluate(() => {
    window.localStorage.clear();
    window.localStorage.setItem("mtg-tool.build-tutorial.v1", "done");
  });
  await page.reload();
  await expect(tile.locator(".collection-overview-cover")).toHaveAttribute("src", LOCAL_COVER);
  await expect(tile.locator(".collection-overview-entry")).toHaveCSS("border-left-color", "rgb(3, 169, 244)");

  // A stale local choice never overwrites the stored one.
  await page.evaluate(
    ([id, cover]) =>
      window.localStorage.setItem(
        `mtg-tool.binder-presentation.${id}`,
        JSON.stringify({ color: "#F44336", image: cover }),
      ),
    [collectionId, LOCAL_COVER],
  );
  const beforeStale = patches.length;
  await page.reload();
  await expect(tile.locator(".collection-overview-entry")).toHaveCSS("border-left-color", "rgb(3, 169, 244)");
  expect(patches, "a stale local choice is never written").toHaveLength(beforeStale);
  // The unconfirmed accent stays local and is not deleted; the matching cover
  // was already confirmed, so only that field is gone.
  expect(
    JSON.parse(
      (await page.evaluate((id) => window.localStorage.getItem(`mtg-tool.binder-presentation.${id}`), collectionId)) ??
        "null",
    ),
  ).toEqual({ color: "#F44336", image: null });
});

test("a pre-facet store refuses the carry-over and keeps the local value until the upgrade", async ({ page }) => {
  await page.route("**/api/images/**", (route) => route.fulfill({ contentType: "image/svg+xml", body: SVG_COVER }));
  await page.goto("/#collection");
  const headers = await writeHeaders(page, new URL(page.url()).origin);
  const name = `Unupgraded ${Date.now().toString(36)}`;
  const created = await page.request.post("/api/collection/named/collections", {
    headers,
    data: { displayName: name },
  });
  expect(created.ok(), await created.text()).toBeTruthy();
  const { collectionId } = (await created.json()) as { collectionId: string };
  const patches: string[] = [];
  page.on("request", (request) => {
    if (
      request.method() === "PATCH" &&
      new URL(request.url()).pathname === `/api/collection/named/collections/${collectionId}`
    )
      patches.push(request.url());
  });
  let upgraded = false;
  await page.route(`**/api/collection/named/collections/${collectionId}`, async (route) => {
    if (route.request().method() !== "PATCH") return route.continue();
    if (upgraded) return route.continue();
    await route.fulfill({
      status: 503,
      json: {
        error: "Binder accent and cover need the binder-presentation storage upgrade on this store",
        code: "binder-presentation-upgrade-required",
      },
    });
  });
  // Only now, or the open page can carry the cover over before the 503 is in place.
  await page.evaluate(
    ([id, cover]) =>
      window.localStorage.setItem(
        `mtg-tool.binder-presentation.${id}`,
        JSON.stringify({ color: "#03A9F4", image: cover }),
      ),
    [collectionId, LOCAL_COVER],
  );
  const refused = page.waitForResponse(
    (response) =>
      response.request().method() === "PATCH" &&
      new URL(response.url()).pathname === `/api/collection/named/collections/${collectionId}`,
  );
  await page.reload();
  expect((await refused).status()).toBe(503);
  const tile = binderBox(page, collectionId);
  await expect(tile.locator(".collection-overview-cover")).toHaveAttribute("src", LOCAL_COVER);
  await expect(tile.locator(".collection-overview-entry")).toHaveCSS("border-left-color", "rgb(3, 169, 244)");
  expect(
    await page.evaluate((id) => window.localStorage.getItem(`mtg-tool.binder-presentation.${id}`), collectionId),
  ).not.toBeNull();

  // After the upgrade, the same leftover is carried over once and removed.
  upgraded = true;
  const carried = page.waitForResponse(
    (response) =>
      response.request().method() === "PATCH" &&
      new URL(response.url()).pathname === `/api/collection/named/collections/${collectionId}`,
  );
  await page.reload();
  expect((await carried).status()).toBe(200);
  // The app may load the overview twice; both pre-upgrade attempts are refused
  // and the one successful carry-over still removes the local value.
  expect(patches.length).toBeGreaterThanOrEqual(2);
  // The carry-over clears the local value after the 200 response is handled, so
  // poll the storage instead of reading it the instant the response arrives.
  await expect
    .poll(() => page.evaluate((id) => window.localStorage.getItem(`mtg-tool.binder-presentation.${id}`), collectionId))
    .toBeNull();
  await expect(tile.locator(".collection-overview-cover")).toHaveAttribute("src", LOCAL_COVER);
});

test("editing a binder with no stored presentation keeps its tile colour", async ({ page }) => {
  await page.goto("/#collection");
  const origin = new URL(page.url()).origin;
  const headers = await writeHeaders(page, origin);
  const name = `Colour ${Date.now().toString(36)}`;
  const created = await page.request.post("/api/collection/named/collections", {
    headers,
    data: { displayName: name },
  });
  expect(created.ok(), await created.text()).toBeTruthy();
  const { collectionId } = (await created.json()) as { collectionId: string };

  await page.reload();
  const tile = binderBox(page, collectionId);
  await expect(tile.getByRole("heading", { name, exact: true })).toBeVisible();
  const before = await tile
    .locator(".collection-overview-entry")
    .evaluate((element) => getComputedStyle(element).borderLeftColor);
  expect(before).not.toBe("rgb(244, 67, 54)");

  // Keep this binder's own screen mounted so the rename must reach it too.
  await tile.getByRole("link", { name }).click();
  // The detail title is a paragraph; target the visible detail instead of a cached overview heading.
  await expect(page.locator(".collection-page:not(.collection-overview):visible .collection-detail-title")).toHaveText(
    name,
  );
  await page.goto("/#collection");

  await tile.getByRole("button", { name: `${name} options` }).click();
  await tile.getByRole("button", { name: "Edit", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Edit binder" });
  await expect(dialog).toBeVisible();
  await expect(dialog.locator(".binder-dialog-color-dot")).toHaveCSS("background-color", before);
  await dialog.getByRole("button", { name: /^Color:/ }).click();
  const panel = dialog.getByRole("dialog", { name: "Color" });
  await expect(panel.locator('.binder-dialog-swatch[aria-pressed="true"]')).toHaveCount(0);
  // The picker is its own centred overlay: the dialog neither grows nor scrolls.
  const overflow = await dialog.evaluate((element) => element.scrollHeight - element.clientHeight);
  expect(overflow).toBeLessThanOrEqual(0);
  // Clicking the overlay's scrim closes only the picker, never the dialog.
  await page.mouse.click(2, 2);
  await expect(panel).toHaveCount(0);
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: /^Color:/ }).click();
  await expect(panel).toBeVisible();
  await page.keyboard.press("Escape");

  const reloads: string[] = [];
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (path === "/api/physical/locations" || path === "/api/collection/named/collections") reloads.push(path);
  });
  const renamed = `${name} renamed`;
  await dialog.getByLabel("Name").fill(renamed);
  const patch = page.waitForResponse(
    (response) =>
      response.request().method() === "PATCH" &&
      new URL(response.url()).pathname === `/api/collection/named/collections/${collectionId}`,
  );
  await dialog.getByRole("button", { name: "Save", exact: true }).click();
  expect((await patch).status()).toBe(200);
  await expect(dialog).toHaveCount(0);
  await expect(tile.getByRole("heading", { name: renamed, exact: true })).toBeVisible();
  // A rename touches no stock, so it must not re-read the summaries.
  expect(reloads).toEqual([]);
  await tile.getByRole("link", { name: renamed }).click();
  await expect(page.locator(".collection-page:not(.collection-overview):visible .collection-detail-title")).toHaveText(
    renamed,
  );
  expect(reloads).toEqual([]);

  const after = await tile
    .locator(".collection-overview-entry")
    .evaluate((element) => getComputedStyle(element).borderLeftColor);
  expect(after).toBe(before);
  const stored = await page.evaluate(
    (id) => window.localStorage.getItem(`mtg-tool.binder-presentation.${id}`),
    collectionId,
  );
  expect(stored).toBeNull();
});

test("Edit binder is centred from the binder screen and the binder list @mobile", async ({ page }) => {
  await page.goto("/#collection");
  const name = `Centred ${Date.now().toString(36)}`;
  const created = await page.request.post("/api/collection/named/collections", {
    headers: await writeHeaders(page, new URL(page.url()).origin),
    data: { displayName: name },
  });
  expect(created.ok(), await created.text()).toBeTruthy();
  const { collectionId } = (await created.json()) as { collectionId: string };
  await page.reload();
  const viewport = page.viewportSize()!;
  const dialog = page.getByRole("dialog", { name: "Edit binder" });

  // Collections tab: the tile's Edit mounts the dialog in the overview.
  const tile = binderBox(page, collectionId);
  await tile.getByRole("button", { name: `${name} options` }).click();
  await tile.getByRole("button", { name: "Edit", exact: true }).click();
  await expect(dialog).toBeVisible();
  expectCentred(await dialog.boundingBox(), viewport);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);

  // Inside the binder: the header's Edit mounts it under the sticky page.
  await page.goto(`/#collection/named/${collectionId}`);
  const screen = page.locator(".collection-page:not(.collection-overview):visible");
  await expect(screen.locator(".collection-detail-title")).toHaveText(name);
  await screen.getByRole("button", { name: `${name} options` }).click();
  await screen.locator(".binder-box-menu__panel").getByRole("button", { name: "Edit", exact: true }).click();
  await expect(dialog).toBeVisible();
  expectCentred(await dialog.boundingBox(), viewport);
});

// The binder card viewer is CollectionImagePreview over the binder page, now
// using CardView; it must own the page scroll for the whole popover, not only
// the rules pane that already contains its overscroll.
const VIEWER_CARDS = ["50000000-0000-4000-8000-000000000001", "50000000-0000-4000-8000-000000000002"];

async function importViewerBinder(page: Page, name: string, printings: string[]) {
  const csv = ["quantity,scryfall_id,finish", ...printings.map((id) => `1,${id},nonfoil`)].join("\n");
  const headers = await writeHeaders(page, new URL(test.info().project.use.baseURL ?? "http://127.0.0.1:4314").origin);
  const preview = await page.request.post("/api/collection/named/import/preview", {
    headers,
    data: { csv, destination: { kind: "new", name } },
  });
  expect(preview.ok(), await preview.text()).toBeTruthy();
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
  expect(applied.ok(), await applied.text()).toBeTruthy();
  return review.destination.proposedCollectionId as string;
}

/** Open the card viewer from a binder page already scrolled away from the top. */
async function openBinderViewer(page: Page, printings: string[], scrollTop: number) {
  const collectionId = await importViewerBinder(page, `Viewer ${Date.now().toString(36)}`, printings);
  await page.goto(`/#collection/named/${collectionId}`);
  await expect(page.locator(".collection-card")).toHaveCount(printings.length);
  await page.evaluate((top) => {
    const filler = document.createElement("div");
    filler.style.height = "3000px";
    document.querySelector("main")!.append(filler);
    window.scrollTo({ top, behavior: "instant" });
  }, scrollTop);
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(scrollTop);
  // A Playwright click would scroll the tile into view and forge the position.
  await page.evaluate(() =>
    document.querySelector<HTMLButtonElement>(".collection-card-image, .collection-card-placeholder")!.click(),
  );
  const viewer = page.locator("dialog.card-view");
  await expect(viewer).toBeVisible();
  return viewer;
}

const pageScroll = (page: Page) => page.evaluate(() => window.scrollY);

/** A wheel's scroll animation settles within a few frames; inspect after it lands. */
async function expectPageStays(page: Page, top: number, message: string) {
  await page.waitForTimeout(250);
  await expect(await pageScroll(page), message).toBe(top);
}

test("binder dialog card viewer locks the page behind the image, the arrows and the rules pane", async ({ page }) => {
  await page.route("**/api/images/**", (route) => route.fulfill({ contentType: "image/svg+xml", body: SVG_COVER }));
  // The viewer rules pane must have real overflow even for a bare fixture card.
  await page.route("**/api/cards/printing-picker**", async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    const longText = Array.from({ length: 24 }, (_, index) => `Viewer text line ${index + 1}.`).join("\n");
    body.faces = [
      {
        faceIndex: 0,
        name: "Ayli, Eternal Pilgrim",
        manaCost: "{W}{B}",
        typeLine: "Legendary Creature — Kor Cleric",
        oracleText: longText,
        power: "2",
        toughness: "3",
        loyalty: null,
        defense: null,
      },
    ];
    await route.fulfill({ response, json: body });
  });

  const viewer = await openBinderViewer(page, VIEWER_CARDS, 300);
  const next = viewer.getByRole("button", { name: "Next card" });
  await expect(next).toBeVisible();
  await expect.poll(() => pageScroll(page), "opening keeps the binder position").toBe(300);

  await viewer.locator(".card-view-art").hover();
  await page.mouse.wheel(0, 600);
  await expectPageStays(page, 300, "the image cannot scroll the page");

  for (const name of ["Previous card", "Next card"]) {
    await viewer.getByRole("button", { name }).hover();
    await page.mouse.wheel(0, 600);
    await expectPageStays(page, 300, `${name} cannot scroll the page`);
  }

  const pane = viewer.locator(".card-view-body");
  // CardView stacks below 860px, where the dialog itself is the single scroller.
  const narrow = (page.viewportSize()?.width ?? 1280) <= 860;
  const scroller = narrow ? viewer : pane;
  await pane.hover();
  const paneTop = await scroller.evaluate((element) => element.scrollTop);
  await page.mouse.wheel(0, 400);
  await expect
    .poll(() => scroller.evaluate((element) => element.scrollTop), "the card view still scrolls")
    .toBeGreaterThan(paneTop);
  const paneEnd = await scroller.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
    return element.scrollTop;
  });
  await page.mouse.wheel(0, 800);
  // The wheel rounds a fractional end to a whole pixel.
  expect(
    Math.abs((await scroller.evaluate((element) => element.scrollTop)) - paneEnd),
    "the scroller stays at its end",
  ).toBeLessThanOrEqual(1);
  await expect.poll(() => pageScroll(page), "the scroller end cannot scroll the page").toBe(300);

  await page.keyboard.press("Escape");
  await expect(viewer).toHaveCount(0);
  await expect.poll(() => pageScroll(page), "closing restores the previous page position").toBe(300);
  await page.evaluate(() => window.scrollBy({ top: 100, behavior: "instant" }));
  await expect.poll(() => pageScroll(page), "closing restores scrollability").toBeGreaterThan(300);
});

test("closing the card viewer keeps the page place when focus had left the dialog", async ({ page }) => {
  await page.route("**/api/images/**", (route) => route.fulfill({ contentType: "image/svg+xml", body: SVG_COVER }));
  const viewer = await openBinderViewer(page, VIEWER_CARDS, 300);
  // The browser returns focus by itself only when it is still inside the dialog;
  // without it the app's own focus call must not scroll the tile into view.
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.keyboard.press("Escape");
  await expect(viewer).toHaveCount(0);
  await page.waitForTimeout(250);
  expect(await pageScroll(page), "closing keeps the page position").toBe(300);
});

test("binder dialog card viewer locks the page when a short viewport fits the card", async ({ page }) => {
  await page.route("**/api/images/**", (route) => route.fulfill({ contentType: "image/svg+xml", body: SVG_COVER }));
  // A shorter wide-layout viewport with one short card: the pane is not the
  // scroller, so only a whole-viewer lock can keep the page behind still.
  await page.setViewportSize({ width: 1024, height: 760 });
  const viewer = await openBinderViewer(page, VIEWER_CARDS, 150);
  const pane = viewer.locator(".card-view-body");
  expect(
    await pane.evaluate((element) => element.scrollHeight - element.clientHeight),
    "the short viewport fits the card",
  ).toBeLessThanOrEqual(1);

  for (const target of [
    viewer.locator(".card-view-art"),
    viewer.getByRole("button", { name: "Previous card" }),
    viewer.getByRole("button", { name: "Next card" }),
  ]) {
    await target.hover();
    await page.mouse.wheel(0, 600);
    await expectPageStays(page, 150, "the page stays locked over the whole viewer");
  }

  await page.keyboard.press("Escape");
  await expect(viewer).toHaveCount(0);
  await expect.poll(() => pageScroll(page), "closing restores the previous page position").toBe(150);
});

test("Edit card keeps its printings list open and scrolled across two choices", async ({ page }) => {
  await page.route("**/api/images/**", (route) => route.fulfill({ contentType: "image/svg+xml", body: SVG_COVER }));
  const printings = Array.from({ length: 24 }, (_, index) => ({
    printingId:
      index === 0 ? VIEWER_CARDS[0]! : `60000000-0000-4000-8000-${(index + 1).toString(16).padStart(12, "0")}`,
    canonicalName: "Ayli, Eternal Pilgrim",
    setCode: `S${String(index + 1).padStart(2, "0")}`,
    setName: "Test Set",
    collectorNumber: String(index + 1),
    language: "en",
    finish: "nonfoil",
    eligible: true,
    images: [
      {
        faceIndex: -1,
        normalUri: { state: "known", value: `https://fixture.invalid/normal/${index}.jpg` },
        smallUri: { state: "known", value: `https://fixture.invalid/small/${index}.jpg` },
      },
    ],
  }));
  await page.route(/\/api\/cards\/printings\?/u, async (route) => {
    const url = new URL(route.request().url());
    if (url.searchParams.get("scope") !== "oracle") return route.continue();
    await route.fulfill({
      json: { state: "resolved", platforms: ["paper"], versionKind: "paper", variants: printings },
    });
  });
  const collectionId = await importViewerBinder(page, `List ${Date.now().toString(36)}`, VIEWER_CARDS.slice(0, 1));
  await page.goto(`/#collection/named/${collectionId}`);
  await page.locator(".collection-card-image, .collection-card-placeholder").first().click();
  const preview = page.locator("dialog.card-view");
  await expect(preview).toBeVisible();
  await preview.getByRole("button", { name: "Edit copy", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Edit card", exact: true });
  await expect(dialog).toBeVisible();
  const toggle = dialog.locator(".collection-lot-correction-printing");
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(toggle).toContainText("Change printing");
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(toggle).toContainText("Close list");
  const grid = dialog.locator(".collection-lot-correction-grid");
  await expect(grid).toBeVisible();
  const tiles = grid.locator(".card-view-tile button");
  await expect(tiles).toHaveCount(24);
  const filter = dialog.locator(".deck-printing-picker-filter input");
  await filter.fill("Test Set");
  await expect(filter).toHaveValue("Test Set");
  await page.waitForTimeout(100);
  await grid.evaluate((element) => {
    element.scrollTop = 60;
  });
  const scrolled = await grid.evaluate((element) => element.scrollTop);
  expect(scrolled).toBeGreaterThan(0);
  for (const index of [4, 5]) {
    const tile = tiles.nth(index);
    await tile.click();
    await expect(tile).toBeFocused();
    await expect(grid).toBeVisible();
    expect(await grid.evaluate((element) => element.scrollTop)).toBe(scrolled);
    await expect(filter).toHaveValue("Test Set");
  }
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(toggle).toContainText("Change printing");
  await expect(grid).toHaveCount(0);
});

test("Signed set in Edit card is still there after a reload", async ({ page }) => {
  await page.route("**/api/images/**", (route) => route.fulfill({ contentType: "image/svg+xml", body: SVG_COVER }));
  const collectionId = await importViewerBinder(page, `Signed ${Date.now().toString(36)}`, VIEWER_CARDS.slice(0, 1));
  await page.goto(`/#collection/named/${collectionId}`);
  const openEdit = async () => {
    await page.locator("dialog.card-view").getByRole("button", { name: "Edit copy", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Edit card", exact: true });
    await expect(dialog).toBeVisible();
    return dialog;
  };
  await page.locator(".collection-card-image, .collection-card-placeholder").first().click();
  const edit = await openEdit();
  await edit.getByLabel("Signed").check();
  await edit.getByLabel("Quantity").fill("2");
  await edit.getByRole("button", { name: "Save", exact: true }).click();
  await expect(edit).toHaveCount(0);

  // The reload brings the open card back by itself.
  await page.reload();
  const reopened = await openEdit();
  await expect(reopened.getByLabel("Signed")).toBeChecked();
  // Altered and Misprint were never answered, so they stay unknown (unchecked).
  await expect(reopened.getByLabel("Altered")).not.toBeChecked();
  await expect(reopened.getByLabel("Misprint")).not.toBeChecked();
  await expect(reopened.getByLabel("Quantity")).toHaveValue("2");
});
