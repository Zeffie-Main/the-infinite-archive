import AxeBuilder from "@axe-core/playwright";
import { randomUUID } from "node:crypto";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { openDeckRows, openEditableList } from "./deck-actions-helpers.js";

// Only the managed harness seeds the authored Build fixture. Without that
// fixture a direct run reports nine fixture mismatches instead of one cause.
if (process.env.MTG_REGISTERED_DECK_E2E_BINDER !== "1") {
  throw new Error(
    "registered-deck-build.spec.ts needs the authored Build fixture. Run 'powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/test-e2e-registered-decks.ps1 -Spec build' instead of this spec directly.",
  );
}

const DECK_ID = "10000000-0000-4000-8000-000000000005";
const EMPTY_DECK_ID = "10000000-0000-4000-8000-000000000006";
const STALE_BINDER_ID = "70000000-0000-4000-8000-000000000007";
const REGISTERED_DECK_ID = "10000000-0000-4000-8000-000000000001";
const FOIL_DECK_ID = "10000000-0000-4000-8000-000000000008";
const FOIL_PRINTING_ID = "50000000-0000-4000-8000-000000000009";
const TITLE = "Unregistered Fixture";
const STALE_TITLE = "Stale Count Fixture";

const CARD_IMAGE_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="420"><rect width="300" height="420" fill="#244236"/></svg>';

async function mockCardImages(page: Page) {
  await page.route("**/api/images/**", (route) =>
    route.fulfill({ status: 200, contentType: "image/svg+xml", body: CARD_IMAGE_SVG }),
  );
}

async function expectAxeClean(page: Page) {
  const results = await new AxeBuilder({ page }).include(".build-review-screen").analyze();
  expect(
    results.violations.filter(({ impact }) => impact === "serious" || impact === "critical"),
    JSON.stringify(results.violations.map(({ id, impact }) => ({ id, impact }))),
  ).toEqual([]);
}

async function registration(page: Page, deckId = DECK_ID) {
  const response = await page.request.get(`/api/decks/${deckId}/registered`);
  expect(response.ok()).toBe(true);
  return (await response.json()) as { state: string; registration: { copyCount: number } | null };
}

async function binderQuantity(page: Page) {
  const body = (await (await page.request.get("/api/collection/named/collections")).json()) as {
    state: string;
    collections: Array<{ displayName: string; totalQuantity: number }>;
  };
  expect(body.state).toBe("available");
  return body.collections.find((collection) => collection.displayName === "Binder")?.totalQuantity;
}

async function expectNoOverflow(dialog: Locator) {
  expect(await dialog.evaluate((node) => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
}

test("the Collection box and the Build review share one set of match rules", async ({ page }) => {
  test.setTimeout(120_000);
  await mockCardImages(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`/#decks/${DECK_ID}`);
  await expect(page.locator("#decks-title")).toContainText(TITLE);
  await page.getByRole("button", { name: "Collection", exact: true }).click();
  const box = page.locator(".deck-collection-panel");
  const register = page.getByRole("button", { name: "Register deck", exact: true });
  // The panel compares the collection after every rule change and carries the current rules in the
  // request, so settle each one before the next.
  const comparison = (expected: { allowProxies?: boolean; useSpecifiedVersions?: boolean }) =>
    page.waitForResponse((response) => {
      if (!response.url().includes("/buildability") || !response.ok()) return false;
      const options = new URL(response.url()).searchParams.get("options");
      if (!options) return false;
      const requested = JSON.parse(options) as { allowProxies?: boolean; useSpecifiedVersions?: boolean };
      return Object.entries(expected).every(([key, value]) => requested[key as keyof typeof requested] === value);
    });
  await expect(register).toBeEnabled();
  let settled = comparison({ allowProxies: true });
  await box.getByRole("switch", { name: "Allow proxies" }).check();
  await settled;
  await expect(register).toBeEnabled();
  // Change specified versions in the box before opening the review, ending on off.
  settled = comparison({ useSpecifiedVersions: true });
  await box.getByRole("switch", { name: "Use specified versions" }).check();
  await settled;
  await expect(register).toBeEnabled();
  // Unchecking returns to the already cached rules, so it makes no request.
  await box.getByRole("switch", { name: "Use specified versions" }).uncheck();
  await expect(register).toBeEnabled();
  await expect(box.getByRole("alert")).toHaveCount(0);

  let previewOptions: { allowProxies?: boolean; useSpecifiedVersions?: boolean } | undefined;
  page.on("request", (request) => {
    if (request.url().endsWith("/registered/preview"))
      previewOptions = (
        request.postDataJSON() as {
          options?: { allowProxies?: boolean; useSpecifiedVersions?: boolean };
        }
      ).options;
  });

  await register.click();
  const dialog = page.getByRole("region", { name: "Register deck", exact: true });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Edit options" }).click();
  await expect(dialog.getByRole("switch", { name: "Allow proxies" })).toBeChecked();
  await expect(dialog.getByRole("switch", { name: "Use specified versions" })).not.toBeChecked();
  await expect.poll(() => previewOptions?.allowProxies).toBe(true);
  // Every rule row has a band, and neighbours differ (#540).
  const bands = await dialog
    .locator(".registration-options .deck-collection-row")
    .evaluateAll((rows) => rows.map((row) => getComputedStyle(row).backgroundColor));
  expect(bands).toHaveLength(8);
  expect(bands).not.toContain("rgba(0, 0, 0, 0)");
  for (const list of [bands.slice(0, 5), bands.slice(5)])
    for (let row = 1; row < list.length; row += 1) expect(list[row]).not.toBe(list[row - 1]);
  expect(previewOptions).toMatchObject({ allowProxies: true, useSpecifiedVersions: false });

  // A review toggle writes the same state the box reads when Collection is reopened.
  await dialog.getByRole("switch", { name: "Use specified versions" }).check();
  await expect(dialog.getByRole("switch", { name: "Use specified versions" })).toBeChecked();
  await page.getByRole("button", { name: "Back to the decklist" }).click();
  await expect(page.locator(".deck-content")).toBeVisible();
  // Back ends the flow: Collection is off, as if the deck were freshly opened from Decks.
  const collection = page.getByRole("button", { name: "Collection", exact: true });
  await expect(collection).toHaveAttribute("aria-pressed", "false");
  await expect(box).toHaveCount(0);
  await collection.click();
  await expect(box.getByRole("switch", { name: "Use specified versions" })).toBeChecked();
  await expect(box.getByRole("switch", { name: "Allow proxies" })).toBeChecked();
});

for (const viewport of [
  { width: 1280, height: 800 },
  { width: 1920, height: 1080 },
])
  test(`the options box stays under the top bar and covers nothing at ${viewport.width}x${viewport.height}`, async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await mockCardImages(page);
    // The authored deck is too short to scroll, so its preview is lengthened here.
    await page.route("**/registered/preview", async (route) => {
      const response = await route.fetch();
      const plan = (await response.json()) as {
        sources: Array<{ lines: Array<{ lotId: string }> }>;
        missing: Array<{ entryId: string }>;
      };
      const [line] = plan.sources[0]!.lines;
      const [missing] = plan.missing;
      plan.sources[0]!.lines = Array.from({ length: 25 }, () => ({ ...line!, lotId: randomUUID() }));
      plan.missing = Array.from({ length: 12 }, () => ({ ...missing!, entryId: randomUUID() }));
      await route.fulfill({ response, json: plan });
    });
    await page.setViewportSize(viewport);
    await page.goto(`/#decks/${DECK_ID}`);
    await page.getByRole("button", { name: "Collection", exact: true }).click();
    await page.getByRole("button", { name: "Register deck", exact: true }).click();
    const options = page.locator(".registration-options");
    const headings = page.locator(".build-review-group > summary");
    const edit = page.getByRole("button", { name: "Edit options" });
    await expect(headings).toHaveCount(2);
    const top = async (target: Locator) => (await target.boundingBox())!.y;
    const bottom = async (target: Locator) => {
      const rect = (await target.boundingBox())!;
      return rect.y + rect.height;
    };
    const barBottom = await bottom(page.locator(".topbar"));

    // At the top nothing sits under the box, closed or open.
    expect((await options.boundingBox())!.height).toBeLessThanOrEqual(110);
    expect(await top(headings.first())).toBeGreaterThanOrEqual(await bottom(options));
    await edit.click();
    await expect(page.getByRole("switch", { name: "Commander", exact: true })).toBeFocused();
    expect(await top(headings.first())).toBeGreaterThanOrEqual(await bottom(options));
    await expectAxeClean(page);

    for (const state of ["open", "closed"]) {
      if (state === "closed") await edit.click();
      await page.evaluate(() => window.scrollTo({ top: document.body.scrollHeight, behavior: "instant" }));
      expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(700);
      await expect.poll(async () => Math.abs((await top(options)) - barBottom)).toBeLessThanOrEqual(1);
      // Tabbing on from the box scrolls the first group heading back into view, clear of the box.
      if (state === "open") await page.locator(".registration-languages summary").focus();
      else await edit.focus();
      await page.keyboard.press("Tab");
      if (state === "open") await page.keyboard.press("Tab");
      await expect(headings.first()).toBeFocused();
      await expect.poll(async () => (await top(headings.first())) - (await bottom(options))).toBeGreaterThanOrEqual(0);
      await expect(headings.first()).toBeInViewport({ ratio: 1 });
    }
    await expectAxeClean(page);
    await expectNoOverflow(page.locator(".build-review-screen"));
  });

test("build/register hides the deck menus and Back resets Collection", async ({ page }) => {
  test.setTimeout(120_000);
  await mockCardImages(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`/#decks/${DECK_ID}`);
  const title = page.locator("#decks-title");
  const menu = page.getByRole("button", { name: "Deck actions" });
  const pencil = page.getByRole("button", { name: "Edit deck name" });
  const collection = page.getByRole("button", { name: "Collection", exact: true });
  await expect(title).toContainText(TITLE);
  await expect(menu).toBeVisible();
  await expect(pencil).toBeVisible();

  await collection.click();
  await expect(collection).toHaveAttribute("aria-pressed", "true");
  // Plain Collection mode keeps the deck actions, as ManaBox does; only the review locks them.
  await expect(menu).toBeVisible();
  await expect(pencil).toBeVisible();
  await page.getByRole("button", { name: "Register deck", exact: true }).click();
  const dialog = page.getByRole("region", { name: "Register deck", exact: true });
  await expect(dialog).toBeVisible();
  await expect(menu).toHaveCount(0);
  await expect(pencil).toHaveCount(0);
  // The deck header is the only visible title; the review adds no Register deck line and repeats no title.
  await expect(title).toHaveCount(1);
  await expect(title).toContainText(TITLE);
  await expect(dialog).not.toContainText(TITLE);
  await expect(page.getByRole("heading", { name: "Register deck", exact: true })).toHaveCount(0);

  await page.getByRole("button", { name: "Back to the decklist" }).click();
  await expect(page.locator(".deck-content")).toBeVisible();
  await expect(collection).toHaveAttribute("aria-pressed", "false");
  await expect(menu).toBeVisible();
  await expect(pencil).toBeVisible();
  await expect(page.locator(".deck-collection-panel")).toHaveCount(0);

  // Re-entering still works.
  await collection.click();
  await expect(collection).toHaveAttribute("aria-pressed", "true");
});

test("new-store Build registers owned copies and leaves missing entries unowned @mobile", async ({
  page,
}, testInfo) => {
  test.setTimeout(180_000);
  await mockCardImages(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`/#decks/${DECK_ID}`);
  await openEditableList(page);
  await expect(page.locator("#decks-title")).toContainText(TITLE);
  const register = page.getByRole("button", { name: "Register deck", exact: true });
  await expect(register).toHaveCount(0);
  await expect(page.getByRole("button", { name: /^Increase .* quantity$/ }).first()).toBeVisible();
  await page.getByRole("button", { name: "Collection", exact: true }).click();
  await expect(page.getByRole("button", { name: /^(Increase|Decrease|Edit) .* quantity/ })).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: /: (In collection|Partly in collection|Not in collection)/ }).first(),
  ).toBeVisible();
  await register.click();
  await expect(page.getByRole("button", { name: "Back to the decklist" })).toBeFocused();
  await expect(page.locator(".deck-content")).toHaveCount(0);
  await expect(page.getByRole("dialog", { name: "Build deck" })).toHaveCount(0);
  await page.getByRole("button", { name: "Back to the decklist" }).click();
  await expect(page.locator(".deck-content")).toBeVisible();
  const collectionToggle = page.getByRole("button", { name: "Collection", exact: true });
  await expect(collectionToggle).toHaveAttribute("aria-pressed", "false");
  await expect(collectionToggle).toBeFocused();
  await collectionToggle.click();
  await expect(register).toBeVisible();
  await register.click();

  let dialog = page.getByRole("region", { name: "Register deck", exact: true });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText("2 copies will be taken from your binders.", { exact: false })).toBeVisible();
  await expect(dialog.locator(".build-review-group--missing")).toContainText("Missing");
  await expect(dialog.locator(".build-review-group--source")).toContainText("Binder");
  // Register deck review carries the per-face flag; the authored faces have small scans.
  const buildArt = dialog.locator(".build-review-thumb img");
  expect(await buildArt.count()).toBeGreaterThan(0);
  for (const src of await buildArt.evaluateAll((nodes) => nodes.map((node) => node.getAttribute("src")))) {
    expect(src).toMatch(/^\/api\/images\//);
    expect(src?.endsWith("/small")).toBe(true);
  }
  await expectNoOverflow(dialog);
  await expectAxeClean(page);
  await page.screenshot({ path: testInfo.outputPath("build-1280.png"), fullPage: true });
  await dialog.getByRole("button", { name: "Register deck", exact: true }).click();

  await expect(page.locator(".deck-content")).toBeVisible();
  expect((await registration(page)).registration?.copyCount).toBe(2);
  expect(await binderQuantity(page)).toBe(0);

  // 390: Update keeps the two own copies and offers no new binder copies; the missing entry stays missing.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "Collection", exact: true }).click();
  await page.getByRole("button", { name: "Edit registration", exact: true }).click();
  dialog = page.getByRole("dialog", { name: "Collection deck" });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: /^Update/ }).click();
  dialog = page.getByRole("region", { name: "Update", exact: true });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText("This deck already owns 2 copies; Update keeps them.", { exact: false })).toBeVisible();
  await expect(dialog.getByText("No copies will be taken from a binder.", { exact: false })).toBeVisible();
  await expect(dialog.locator(".build-review-group--missing")).toContainText("Missing");
  await expectNoOverflow(dialog);
  await expectAxeClean(page);
  await page.screenshot({ path: testInfo.outputPath("update-390.png"), fullPage: true });
  await expect(page.locator(".deck-content")).toHaveCount(0);
  await page.getByRole("button", { name: "Back to the decklist" }).click();
  await expect(collectionToggle).toHaveAttribute("aria-pressed", "false");
  await expect(collectionToggle).toBeFocused();
  await collectionToggle.click();
  await page.getByRole("button", { name: "Edit registration", exact: true }).click();
  await page
    .getByRole("dialog", { name: "Collection deck" })
    .getByRole("button", { name: /^Update/ })
    .click();
  await dialog.getByRole("button", { name: "Update", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  expect((await registration(page)).registration?.copyCount).toBe(2);
});

// Before the all-missing test: that one registers this deck, after which there is no Register deck button.
test("Copy missing cards copies the Missing list as plain text", async ({ page, context }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`/#decks/${EMPTY_DECK_ID}`);
  await page.getByRole("button", { name: "Collection", exact: true }).click();
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: new URL(page.url()).origin });
  await page.getByRole("button", { name: "Register deck", exact: true }).click();
  const dialog = page.getByRole("region", { name: "Register deck", exact: true });
  const missing = dialog.locator(".build-review-group--missing");
  await expect(missing).toContainText("Unfiled Absence");
  const expected = await missing
    .locator("li")
    .evaluateAll((rows) =>
      rows
        .map(
          (row) =>
            `${row.querySelector(".build-review-quantity")?.textContent ?? ""} ${row.querySelector(".build-review-card strong")?.textContent ?? ""}`,
        )
        .join("\n"),
    );
  expect(expected).toContain("Unfiled Absence");
  await missing.getByRole("button", { name: "Copy missing cards", exact: true }).click();
  await expect(missing.getByRole("button", { name: "Copied", exact: true })).toBeVisible();
  await expect(missing.getByRole("status")).toHaveText("Copied.");
  // Windows normalizes clipboard line endings to CRLF; the copied text uses LF.
  const clipboard = await page.evaluate(() => navigator.clipboard.readText());
  expect(clipboard.replace(/\r\n/g, "\n")).toBe(expected);
});

test("all-missing Build and Update stay registered without creating copies @mobile", async ({ page }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`/#decks/${EMPTY_DECK_ID}`);
  const binderBefore = await binderQuantity(page);
  await page.getByRole("button", { name: "Collection", exact: true }).click();
  await page.getByRole("button", { name: "Register deck", exact: true }).click();
  let dialog = page.getByRole("region", { name: "Register deck", exact: true });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText("No copies will be taken from a binder.", { exact: false })).toBeVisible();
  await expect(dialog.locator(".build-review-group--missing")).toContainText("Missing");
  await expectNoOverflow(dialog);
  await expectAxeClean(page);
  await dialog.getByRole("button", { name: "Register deck", exact: true }).click();

  await expect(page.locator(".deck-content")).toBeVisible();
  const state = await registration(page, EMPTY_DECK_ID);
  expect(state.registration?.copyCount).toBe(0);
  expect(await binderQuantity(page)).toBe(binderBefore);

  // 390: Update keeps zero owned copies and still offers no binder copy.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "Collection", exact: true }).click();
  await page.getByRole("button", { name: "Edit registration", exact: true }).click();
  dialog = page.getByRole("dialog", { name: "Collection deck" });
  await dialog.getByRole("button", { name: /^Update/ }).click();
  dialog = page.getByRole("region", { name: "Update", exact: true });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText("No copies will be taken from a binder.", { exact: false })).toBeVisible();
  await expect(dialog.locator(".build-review-group--missing")).toContainText("Missing");
  await expectNoOverflow(dialog);
  await expectAxeClean(page);
  await dialog.getByRole("button", { name: "Update", exact: true }).click();
  expect((await registration(page, EMPTY_DECK_ID)).registration?.copyCount).toBe(0);
});

test("Build refreshes the Collections binder count without a reload", async ({ page }) => {
  test.setTimeout(180_000);
  await mockCardImages(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto("/#collection");
  const tile = page.locator(`[data-collection-id="${STALE_BINDER_ID}"]`);
  await expect(tile).toContainText("2 Cards");
  // A full document reload would clear this marker; the round trip must stay in the SPA.
  await page.evaluate(() => {
    (window as Window & { __mtgSpa?: boolean }).__mtgSpa = true;
  });

  await page.getByRole("link", { name: "Decks", exact: true }).click();
  await page.locator(".deck-tile").filter({ hasText: STALE_TITLE }).click();
  await expect(page.locator("#decks-title")).toContainText(STALE_TITLE);
  await page.getByRole("button", { name: "Collection", exact: true }).click();
  await page.getByRole("button", { name: "Register deck", exact: true }).click();
  const dialog = page.getByRole("region", { name: "Register deck", exact: true });
  await expect(dialog.getByText("2 copies will be taken from your binders.", { exact: false })).toBeVisible();
  await dialog.getByRole("button", { name: "Register deck", exact: true }).click();
  await expect(page.locator(".deck-content")).toBeVisible();

  const locations = (await (await page.request.get("/api/physical/locations")).json()) as {
    locations: Array<{ kind: string; id: string; quantity: number }>;
  };
  expect(
    locations.locations.find((location) => location.kind === "binder" && location.id === STALE_BINDER_ID)?.quantity,
  ).toBe(0);
  expect(await page.evaluate(() => (window as Window & { __mtgSpa?: boolean }).__mtgSpa)).toBe(true);

  await page.getByRole("link", { name: "Collections", exact: true }).click();
  await expect(tile).toContainText("0 Cards");

  // Disassemble from the deck route must refresh the same retained tile too.
  await page.getByRole("link", { name: "Decks", exact: true }).click();
  await page.locator(".deck-tile").filter({ hasText: STALE_TITLE }).click();
  await page.getByRole("button", { name: "Collection", exact: true }).click();
  await page.getByRole("button", { name: "Edit registration", exact: true }).click();
  await page
    .getByRole("dialog", { name: "Collection deck" })
    .getByRole("button", { name: /^Disassemble/ })
    .click();
  await page
    .getByRole("dialog", { name: "Disassemble deck" })
    .getByRole("button", { name: /^Move cards/ })
    .click();
  const moveDialog = page.getByRole("dialog", { name: "Move cards" });
  await moveDialog.getByRole("radio", { name: /Stale Binder/ }).click();
  await moveDialog.getByRole("button", { name: "Move cards", exact: true }).click();
  await expect(moveDialog).toHaveCount(0);
  await page.getByRole("link", { name: "Collections", exact: true }).click();
  await expect(tile).toContainText("2 Cards");
});

test("the deck list shows the foil printing that Register deck took, without a reload", async ({ page }) => {
  test.setTimeout(120_000);
  await mockCardImages(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`/#decks/${FOIL_DECK_ID}`);
  await openDeckRows(page);
  const list = page.locator(".deck-content");
  const foilMark = list.getByRole("img", { name: "Foil", exact: true });
  const preview = page.getByRole("complementary", { name: "Deck card" });
  const takenArt = preview.locator(`img[src*="/api/images/${FOIL_PRINTING_ID}/"]`);
  await expect(preview).toContainText(/Test Set\s*#8 · Regular/);
  await expect(foilMark).toHaveCount(0);
  await expect(takenArt).toHaveCount(0);

  await page.getByRole("button", { name: "Collection", exact: true }).click();
  await page.getByRole("button", { name: "Register deck", exact: true }).click();
  const dialog = page.getByRole("region", { name: "Register deck", exact: true });
  await expect(
    dialog.getByText("The deck list will show the exact printings and foils of these copies.", { exact: false }),
  ).toBeVisible();
  await dialog.getByRole("button", { name: "Register deck", exact: true }).click();

  await expect(foilMark).toBeVisible();
  await expect(preview).toContainText(/Alternate Set\s*#9 · Foil/);
  await expect(takenArt.first()).toBeVisible();
});

test("a transient registration probe failure shows Retry instead of the legacy flow", async ({ page }) => {
  test.setTimeout(120_000);
  let probes = 0;
  await page.route(`**/api/decks/${REGISTERED_DECK_ID}/registered`, async (route) => {
    // First fail the facet probe, then the mounted registration control's read.
    if ([1, 3].includes(++probes)) {
      await route.abort("failed");
      return;
    }
    await route.continue();
  });
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`/#decks/${REGISTERED_DECK_ID}`);
  const alert = page.getByRole("alert").filter({ hasText: "Retry" });
  await expect(alert).toBeVisible();
  await alert.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(alert).toBeVisible();
  await expect(page.getByRole("button", { name: /^(Register deck|Edit registration)$/ })).toHaveCount(0);
  await alert.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(alert).toHaveCount(0);
  await page.getByRole("button", { name: "Collection", exact: true }).click();
  await expect(page.getByRole("button", { name: "Edit registration", exact: true })).toBeVisible();
});

test("registration has one collection-mode trigger and none on an earlier saved version @mobile", async ({ page }) => {
  const deckId = "10000000-0000-4000-8000-000000000002";
  const saved = await (await page.request.get(`/api/decks/${deckId}`)).json();
  const health = await (await page.request.get("/api/health")).json();
  const changed = await page.request.post(`/api/decks/${deckId}/versions`, {
    headers: {
      Origin: new URL(test.info().project.use.baseURL ?? "").origin,
      "x-mtg-tool-write-token": health.writeToken,
    },
    data: {
      document: { ...saved.document, version: { ...saved.document.version, notes: "Authored newer state" } },
      expectedActiveVersionId: saved.document.version.versionId,
      expectedCatalogReview: saved.catalogReview,
    },
  });
  expect(changed.ok(), await changed.text()).toBe(true);
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`/#decks/${deckId}`);
    await page.reload();
    await expect(page.getByRole("button", { name: "Edit registration", exact: true })).toHaveCount(0);
    await page.getByRole("button", { name: "Collection", exact: true }).click();
    await expect(page.getByRole("button", { name: "Edit registration", exact: true })).toHaveCount(1);
    await page.getByText("Version history", { exact: true }).click();
    await page.getByLabel("Choose a saved deck state").selectOption(saved.document.version.versionId);
    await expect(page.getByText("This is an earlier saved version.", { exact: false })).toBeVisible();
    await expect(page.getByRole("button", { name: /^(Register deck|Edit registration)$/ })).toHaveCount(0);
  }
});

test("Collection mode hides the registration trigger after the second read fails", async ({ page }) => {
  let reads = 0;
  await page.route(`**/api/decks/${REGISTERED_DECK_ID}/registered`, async (route) => {
    if (++reads === 2) await route.abort("failed");
    else await route.continue();
  });
  await page.goto(`/#decks/${REGISTERED_DECK_ID}`);
  const alert = page.locator(".deck-buildability-control").getByRole("alert").filter({ hasText: "Retry" });
  await expect(alert).toBeVisible();
  await page.getByRole("button", { name: "Collection", exact: true }).click();
  await expect(page.getByRole("button", { name: /^(Register deck|Edit registration)$/ })).toHaveCount(0);
  await alert.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(alert).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Edit registration", exact: true })).toBeVisible();
});

test("a conflicted Apply requires a fresh review before retrying", async ({ page }) => {
  let previews = 0;
  await page.route(`**/api/decks/${REGISTERED_DECK_ID}/registered/preview`, async (route) => {
    previews++;
    const response = await route.fetch();
    expect(response.ok(), await response.text()).toBe(true);
    await route.fulfill({ response });
  });
  await page.route(`**/api/decks/${REGISTERED_DECK_ID}/registered/apply`, async (route) => {
    await route.fulfill({
      status: 409,
      contentType: "application/json",
      body: JSON.stringify({ error: "Registration changed. Review again." }),
    });
  });
  await page.goto(`/#decks/${REGISTERED_DECK_ID}`);
  await page.getByRole("button", { name: "Collection", exact: true }).click();
  await page.getByRole("button", { name: "Edit registration", exact: true }).click();
  await page
    .getByRole("dialog", { name: "Collection deck" })
    .getByRole("button", { name: /^Update/ })
    .click();
  const dialog = page.getByRole("region", { name: "Update", exact: true });
  const apply = dialog.getByRole("button", { name: "Update", exact: true });
  await expect(apply).toBeEnabled();
  await apply.click();
  await expect(dialog.getByRole("alert")).toContainText("Review again");
  await expect(apply).toBeDisabled();
  // A stale review keeps the header locked; only leaving the flow restores it.
  await expect(page.getByRole("button", { name: "Deck actions" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Edit deck name" })).toHaveCount(0);
  expect(previews).toBe(1);
  await dialog.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(apply).toBeEnabled();
  expect(previews).toBe(2);
  await expect(page.getByRole("button", { name: "Deck actions" })).toHaveCount(0);
  await page.getByRole("button", { name: "Back to the decklist" }).click();
  await expect(page.getByRole("button", { name: "Collection", exact: true })).toHaveAttribute("aria-pressed", "false");
  await expect(page.getByRole("button", { name: "Deck actions" })).toBeVisible();
});

test("a stale saved version offers deck reload instead of re-previewing the same version", async ({ page }) => {
  let previews = 0;
  await page.route(`**/api/decks/${REGISTERED_DECK_ID}/registered/preview`, async (route) => {
    previews++;
    await route.continue();
  });
  await page.route(`**/api/decks/${REGISTERED_DECK_ID}/registered/apply`, async (route) => {
    await route.fulfill({
      status: 409,
      contentType: "application/json",
      body: JSON.stringify({ code: "stale-deck", error: "The saved deck changed. Reload the deck." }),
    });
  });
  await page.goto(`/#decks/${REGISTERED_DECK_ID}`);
  await page.getByRole("button", { name: "Collection", exact: true }).click();
  await page.getByRole("button", { name: "Edit registration", exact: true }).click();
  await page
    .getByRole("dialog", { name: "Collection deck" })
    .getByRole("button", { name: /^Update/ })
    .click();
  const dialog = page.getByRole("region", { name: "Update", exact: true });
  await dialog.getByRole("button", { name: "Update", exact: true }).click();
  await expect(dialog.getByRole("button", { name: "Retry", exact: true })).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Update", exact: true })).toBeDisabled();
  await expect(page.getByRole("button", { name: "Deck actions" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Edit deck name" })).toHaveCount(0);
  const read = page.waitForResponse((response) => response.url().endsWith(`/api/decks/${REGISTERED_DECK_ID}`));
  await dialog.getByRole("button", { name: "Reload deck", exact: true }).click();
  expect((await read).ok()).toBe(true);
  await expect(dialog).toHaveCount(0);
  // A stale saved version closes the flow cleanly: Collection off, deck menu back.
  await expect(page.getByRole("button", { name: "Collection", exact: true })).toHaveAttribute("aria-pressed", "false");
  await expect(page.getByRole("button", { name: "Deck actions" })).toBeVisible();
  expect(previews).toBe(1);
});

test("changing decks clears Collection registration availability during a failed first probe", async ({ page }) => {
  await page.goto(`/#decks/${REGISTERED_DECK_ID}`);
  await page.getByRole("button", { name: "Collection", exact: true }).click();
  await expect(page.getByRole("button", { name: "Edit registration", exact: true })).toBeVisible();
  await page.route(`**/api/decks/${EMPTY_DECK_ID}/registered`, async (route) => route.abort("failed"));
  await page.goto(`/#decks/${EMPTY_DECK_ID}`);
  await expect(page.getByRole("alert").filter({ hasText: "Retry" })).toBeVisible();
  await page.getByRole("button", { name: "Collection", exact: true }).click();
  await expect(page.getByRole("button", { name: /^(Register deck|Edit registration)$/ })).toHaveCount(0);
});

test("Build takes another registered deck's copies only when Look in other decks is on @mobile", async ({ page }) => {
  test.setTimeout(180_000);
  const writeHeaders = {
    Origin: new URL(test.info().project.use.baseURL ?? "").origin,
    "x-mtg-tool-write-token": (await (await page.request.get("/api/health")).json()).writeToken as string,
  };
  const source = await (await page.request.get(`/api/decks/${REGISTERED_DECK_ID}`)).json();
  const created = await page.request.post("/api/decks", {
    headers: writeHeaders,
    data: { title: "Take Target", expectedCatalogReview: source.catalogReview },
  });
  expect(created.ok(), await created.text()).toBe(true);
  const target = (await created.json()).document;
  const document = {
    ...target,
    version: {
      ...target.version,
      entries: [
        {
          ...source.document.version.entries[0],
          entryId: randomUUID(),
          quantity: 2,
        },
      ],
    },
  };
  const appended = await page.request.post(`/api/decks/${target.deckId}/versions`, {
    headers: writeHeaders,
    data: {
      document,
      expectedActiveVersionId: target.version.versionId,
      expectedCatalogReview: source.catalogReview,
    },
  });
  expect(appended.ok(), await appended.text()).toBe(true);

  let appliedOptions: { lookInOtherDecks?: boolean } | undefined;
  page.on("request", (request) => {
    if (request.url().endsWith("/registered/apply"))
      appliedOptions = (request.postDataJSON() as { options?: { lookInOtherDecks?: boolean } }).options;
  });

  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`/#decks/${target.deckId}`);
  await expect(page.locator("#decks-title")).toContainText("Take Target");
  await page.getByRole("button", { name: "Collection", exact: true }).click();
  await page.getByRole("button", { name: "Register deck", exact: true }).click();
  const dialog = page.getByRole("region", { name: "Register deck", exact: true });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText("No copies will be taken from a binder.", { exact: false })).toBeVisible();
  await expect(dialog.locator(".build-review-group--source")).toHaveCount(0);
  await expect(dialog.locator(".build-review-group--missing")).toContainText("Missing");

  await dialog.getByRole("button", { name: "Edit options" }).click();
  await dialog.getByRole("switch", { name: "Look in other decks" }).check();
  await expect(dialog.getByText("2 copies will be taken from other decks.", { exact: false })).toBeVisible();
  const deckGroup = dialog.locator(".build-review-group--source");
  await expect(deckGroup).toContainText("Ayli, Eternal Pilgrim");
  await expect(deckGroup).toContainText("Deck");
  await expect(deckGroup).toContainText("taken from this deck");
  await expect(deckGroup).toContainText("2 cards");
  await expectNoOverflow(dialog);
  await expectAxeClean(page);

  // The reviewed options and source deck survive the 390 layout before apply.
  await page.setViewportSize({ width: 390, height: 844 });
  await expectNoOverflow(dialog);
  await expectAxeClean(page);
  await dialog.getByRole("button", { name: "Register deck", exact: true }).click();

  await expect(dialog).toHaveCount(0);
  await expect(page.locator(".deck-content")).toBeVisible();
  expect(appliedOptions?.lookInOtherDecks).toBe(true);
  expect((await registration(page, target.deckId)).registration?.copyCount).toBe(2);
  const sourceState = await registration(page, REGISTERED_DECK_ID);
  expect(sourceState.registration).not.toBeNull();
  expect(sourceState.registration?.copyCount).toBe(0);
});
