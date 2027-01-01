import { randomUUID } from "node:crypto";
import { expect, type Page, test } from "@playwright/test";
import { seedDeck, seedDeckEntries } from "./build-seed.js";

async function expectBackdropCoversWindow(
  page: Page,
  width: number,
  height: number,
  selector = ".deck-modal-backdrop",
) {
  const box = await page.locator(selector).boundingBox();
  expect(box, "the dialog backdrop is mounted").not.toBeNull();
  expect({
    x: Math.round(box!.x),
    y: Math.round(box!.y),
    width: Math.round(box!.width),
    height: Math.round(box!.height),
  }).toEqual({ x: 0, y: 0, width, height });
}

type StickyMetrics = { barTop: number; previewTop: number | null; topbarTop: number; scrollY: number };

/** The sticky bar, the preview rail and the root scroll position, all viewport-relative. */
async function stickyMetrics(page: Page): Promise<StickyMetrics> {
  return page.evaluate(() => {
    const bar = document.querySelector<HTMLElement>(".build-tabs");
    const preview = document.querySelector<HTMLElement>(".deck-list-preview-anchor");
    const topbar = document.querySelector<HTMLElement>(".topbar");
    if (!bar || !topbar) throw new Error("missing Build tabs or top bar");
    return {
      barTop: Math.round(bar.getBoundingClientRect().top),
      previewTop: preview ? Math.round(preview.getBoundingClientRect().top) : null,
      topbarTop: Math.round(topbar.getBoundingClientRect().top),
      scrollY: window.scrollY,
    };
  });
}

function expectSameStickyPlace(before: StickyMetrics, after: StickyMetrics, mobile: boolean) {
  expect(after.scrollY).toBe(before.scrollY);
  expect(Math.abs(after.barTop - before.barTop)).toBeLessThanOrEqual(1);
  expect(Math.abs(after.topbarTop - before.topbarTop)).toBeLessThanOrEqual(1);
  if (!mobile) {
    expect(after.previewTop).not.toBeNull();
    expect(Math.abs(after.previewTop! - before.previewTop!)).toBeLessThanOrEqual(1);
  }
}

const multiPrinting = {
  name: "Fixture Tongue",
  oracleId: "40000000-0000-4000-8000-000000000012",
  originalPrintingId: "30000000-0000-4000-8000-000000000013",
  otherPrintingId: "30000000-0000-4000-8000-000000000012",
};

const CARD_IMAGE_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="420"><rect width="300" height="420" fill="#244236"/></svg>';

/** The isolated catalog serves no real scans; a loaded image keeps the row's art mounted. */
async function mockCardImages(page: Page) {
  await page.route("**/api/images/**", (route) =>
    route.fulfill({ status: 200, contentType: "image/svg+xml", body: CARD_IMAGE_SVG }),
  );
}

/** Seeds one card with two catalog printings; the shared fixture seed only makes single-printing cards. */
async function seedMultiPrintingDeck(page: Page, title: string) {
  const health = await (await page.request.get("/api/health")).json();
  const headers = { Origin: "http://127.0.0.1:4311", "x-mtg-tool-write-token": health.writeToken };
  const created = await page.request.post("/api/decks", { headers, data: { title } });
  expect(created.ok(), await created.text()).toBe(true);
  const saved = await created.json();
  const document = {
    ...saved.document,
    version: {
      ...saved.document.version,
      entries: [
        {
          entryId: randomUUID(),
          name: multiPrinting.name,
          board: "mainboard",
          quantity: 1,
          identity: { state: "known", oracleId: multiPrinting.oracleId },
          printing: {
            state: "printing",
            printingId: multiPrinting.originalPrintingId,
            finish: { state: "exact", value: "nonfoil" },
          },
        },
      ],
    },
  };
  const revised = await page.request.post(`/api/decks/${saved.document.deckId}/versions`, {
    headers,
    data: {
      document,
      expectedActiveVersionId: saved.document.version.versionId,
      expectedCatalogReview: saved.catalogReview,
    },
  });
  expect(revised.ok(), await revised.text()).toBe(true);
  return saved.document.deckId as string;
}

for (const view of ["stacks", "columns", "list"] as const) {
  test(`Build ${view}: Change printing filters the collection and Escape leaves the deck untouched @mobile`, async ({
    page,
  }, testInfo) => {
    const { deckId } = await seedDeck(page, `Build printing ${view} ${testInfo.project.name}`, 3);
    const savedVersion = async () =>
      (await (await page.request.get(`/api/decks/${deckId}`)).json()).document.version.versionId as string;
    const before = await savedVersion();
    await page.goto(`/#decks/${deckId}`);
    await page.getByRole("button", { name: "Build mode", exact: true }).click();
    await page.getByRole("combobox", { name: "View", exact: true }).selectOption(view);
    const card = page.getByRole("button", { name: /^View Fixture Art 01 card details/ }).first();
    await card.click({ button: "right" });
    await page
      .getByRole("menu", { name: "Fixture Art 01 actions" })
      .getByRole("menuitem", { name: "Change printing…" })
      .click();
    const dialog = page.getByRole("dialog", { name: "Change printing" });
    await expect(dialog).toBeVisible();
    const tile = dialog.locator(".deck-printing-sheet-card").filter({ hasText: "#A01" });
    await expect(tile).toHaveCount(1);
    await expect(tile.locator(".deck-printing-sheet-finish strong")).toHaveText(["Regular"]);
    await expect(tile.getByRole("button", { name: /^(Regular|Foil|Etched|Use .*|.* · Current)$/ })).toHaveCount(0);
    await expect(tile.locator(".deck-printing-sheet-assign")).toHaveCount(0);
    await expect(dialog.getByRole("searchbox")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    expect(await savedVersion()).toBe(before);
  });
}

test("Build mode: the printing and commander backdrops cover the whole window @mobile", async ({ page }, testInfo) => {
  const { deckId } = await seedDeck(page, `Build backdrop ${testInfo.project.name}`, 3);
  await page.route("**/api/collection/printing-counts?*", (route) => route.fulfill({ json: { counts: [] } }));
  const own = page.viewportSize()!;
  const sizes: Array<[number, number]> =
    testInfo.project.name === "chromium-mobile"
      ? [[own.width, own.height]]
      : [
          [1920, 1080],
          [1280, 720],
        ];
  for (const [width, height] of sizes) {
    await page.setViewportSize({ width, height });
    await page.goto(`/#decks/${deckId}`);
    await page.getByRole("button", { name: "Build mode", exact: true }).click();
    const card = page.getByRole("button", { name: /^View Fixture Art 01 card details/ }).first();
    await card.click({ button: "right" });
    await page
      .getByRole("menu", { name: "Fixture Art 01 actions" })
      .getByRole("menuitem", { name: "Change printing…" })
      .click();
    const printing = page.getByRole("dialog", { name: "Change printing" });
    await expect(printing).toBeVisible();
    await expectBackdropCoversWindow(page, width, height, ".deck-printing-backdrop");
    // A press in the far corner used to miss the shrunken backdrop and hit the header.
    await page.locator(".deck-printing-backdrop").click({ position: { x: 4, y: 4 } });
    await expect(printing).toBeHidden();

    const choose = page.getByRole("button", { name: "Choose commander", exact: true });
    await choose.click();
    const commander = page.getByRole("dialog", { name: "Add a Commander" });
    await expect(commander).toBeVisible();
    await expectBackdropCoversWindow(page, width, height);
    await page.locator(".deck-modal-backdrop").click({ position: { x: 4, y: 4 } });
    await expect(commander).toBeHidden();
    await expect(choose).toBeFocused();
  }
});

test("Build mode: opening and closing Change printing keeps the sticky chrome in place @mobile", async ({
  page,
}, testInfo) => {
  const mobile = testInfo.project.name === "chromium-mobile";
  await page.setViewportSize(mobile ? { width: 390, height: 800 } : { width: 1280, height: 900 });
  const { deckId } = await seedDeckEntries(
    page,
    `Printing scroll ${randomUUID()}`,
    Array.from({ length: 40 }, () => ({
      name: "Fixture Art 01",
      quantity: 1,
      board: "mainboard" as const,
      oracleId: "40000000-0000-4000-8000-000000000001",
      printingId: "30000000-0000-4000-8000-000000000001",
    })),
  );
  await page.goto(`/#decks/${deckId}`);
  await page.getByRole("button", { name: "Build mode", exact: true }).click();
  await page.getByRole("combobox", { name: "View", exact: true }).selectOption("list");
  await expect(page.locator(".build-tabs")).toBeVisible();
  await page.evaluate(() => window.scrollTo({ top: 1200, behavior: "instant" }));
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(900);
  const card = page.getByRole("button", { name: /^View Fixture Art 01 card details/ }).nth(20);
  await card.click({ button: "right" });
  const menu = page.getByRole("menu", { name: "Fixture Art 01 actions" });
  await expect(menu).toBeVisible();
  const before = await stickyMetrics(page);
  expect(before.scrollY).toBeGreaterThan(900);
  await menu.getByRole("menuitem", { name: "Change printing…" }).click();
  const dialog = page.getByRole("dialog", { name: "Change printing" });
  await expect(dialog).toBeVisible();
  const during = await stickyMetrics(page);
  // The lock owns the root scroller and the page behind must not move off its scroll position.
  expect(await page.evaluate(() => getComputedStyle(document.documentElement).overflowY)).toBe("hidden");
  await page.evaluate(() => window.scrollBy(0, 600));
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(before.scrollY);
  expectSameStickyPlace(before, during, mobile);

  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  expectSameStickyPlace(before, await stickyMetrics(page), mobile);

  await card.click({ button: "right" });
  await expect(menu).toBeVisible();
  await menu.getByRole("menuitem", { name: "Change printing…" }).click();
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Close printing choices" }).click();
  await expect(dialog).toBeHidden();
  expectSameStickyPlace(before, await stickyMetrics(page), mobile);
});

test("Build mode: the shared printing tile adds a copy of another printing @mobile", async ({ page }, testInfo) => {
  const deckId = await seedMultiPrintingDeck(page, `Build printing stays ${testInfo.project.name}`);
  await mockCardImages(page);
  await page.goto(`/#decks/${deckId}`);
  await page.getByRole("button", { name: "Build mode", exact: true }).click();
  const board = page.getByRole("region", { name: "Mainboard" });
  const card = board.getByRole("button", {
    name: new RegExp(`^View ${multiPrinting.name} card details`),
  });
  await expect(card.locator("img.card-stack-face")).toHaveAttribute(
    "src",
    new RegExp(multiPrinting.originalPrintingId),
  );
  await card.click({ button: "right" });
  await page
    .getByRole("menu", { name: `${multiPrinting.name} actions` })
    .getByRole("menuitem", { name: "Change printing…" })
    .click();
  const dialog = page.getByRole("dialog", { name: "Change printing" });
  // Both printings share TNG #T01; the entry current (ja) stays listed beside English.
  await expect(dialog.locator(".deck-printing-sheet-card")).toHaveCount(2);
  const other = dialog.locator(`[data-printing-id="${multiPrinting.otherPrintingId}"]`);
  await expect(other.locator(".deck-printing-sheet-art img")).toHaveAttribute(
    "src",
    new RegExp(multiPrinting.otherPrintingId),
  );
  await expect(dialog.getByRole("button", { name: /^(Regular|Foil|Etched|Use .*|.* · Current)$/ })).toHaveCount(0);
  await other.getByRole("button", { name: /Increase Regular .* quantity/ }).click();
  await expect(other.getByRole("textbox", { name: /Regular .* quantity/ })).toHaveValue("1");
});

test("Printing picker finds and saves a flavor-named printing", async ({ page }, testInfo) => {
  const deckId = await seedMultiPrintingDeck(page, `Flavor printing ${testInfo.project.name}`);
  await page.goto(`/#decks/${deckId}`);
  await page.getByRole("button", { name: "Build mode", exact: true }).click();
  await page.getByRole("combobox", { name: "View", exact: true }).selectOption("list");
  const card = page
    .getByRole("region", { name: "Mainboard" })
    .getByRole("button", { name: /^View Fixture Tongue card details/ })
    .first();
  await card.click({ button: "right" });
  await page
    .getByRole("menu", { name: "Fixture Tongue actions" })
    .getByRole("menuitem", { name: "Change printing…" })
    .click();
  const dialog = page.getByRole("dialog", { name: "Change printing" });
  await dialog.getByRole("searchbox").fill("fixture flavor");
  const tile = dialog.locator(`[data-printing-id="${multiPrinting.otherPrintingId}"]`);
  await expect(tile).toContainText("Fixture Flavor");
  await tile.getByRole("button", { name: /Increase Regular .* quantity/ }).click();
  await dialog.getByRole("button", { name: "Close printing choices" }).click();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("All changes saved").first()).toBeVisible();
  await page.reload();
  await page.getByRole("button", { name: "Build mode", exact: true }).click();
  await page.getByRole("combobox", { name: "View", exact: true }).selectOption("list");
  const row = page.locator(".deck-entry-row").filter({ hasText: "Fixture Flavor" });
  await expect(row).toContainText("Fixture Tongue");
  const saved = await (await page.request.get(`/api/decks/${deckId}`)).json();
  expect(
    saved.document.version.entries.some(
      (entry: { printing: { printingId?: string } }) => entry.printing.printingId === multiPrinting.otherPrintingId,
    ),
  ).toBe(true);
});

test("Build card detail: another printing is a draft until Save, and Undo takes it back", async ({ page }) => {
  await mockCardImages(page);
  await page.addInitScript(() => window.localStorage.setItem("mtg-tool.printing-languages.v1", "on"));
  const { deckId } = await seedDeckEntries(page, `Build detail printing ${randomUUID()}`, [
    {
      name: "Fixture Dawn // Fixture Dusk",
      quantity: 2,
      board: "mainboard",
      oracleId: "10000000-0000-4000-8000-000000000001",
      printingId: "20000000-0000-4000-8000-000000000002",
    },
  ]);
  const before = await savedDeckVersion(page, deckId);
  const writes: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname === `/api/decks/${deckId}/versions`)
      writes.push(request.url());
  });
  await page.goto(`/#decks/${deckId}`);
  await page.getByRole("button", { name: "Build mode", exact: true }).click();
  const cards = page
    .getByRole("region", { name: "Mainboard" })
    .getByRole("button", { name: /^View Fixture Dawn .*card details/ });
  await cards.first().click();
  const view = page.locator("dialog.card-view");
  const other = view.getByRole("region", { name: "Printings" }).getByRole("button", { name: /#001★/ });
  await other.click();
  await expect(other).toHaveAttribute("aria-pressed", "true");
  await expect(other).not.toHaveAccessibleName(/in deck/);
  await view.getByRole("button", { name: "Use this printing for 1 copy" }).click();
  await expect(other).toHaveAccessibleName(/1 in deck/);
  await page.keyboard.press("Escape");
  await expect(cards).toHaveCount(2);
  await expect(page.locator('[data-save-state="unsaved"]')).toBeVisible();
  await page.waitForTimeout(1200);
  expect(writes).toEqual([]);
  expect((await savedDeckVersion(page, deckId)).versionId).toBe(before.versionId);

  await page.keyboard.press("Control+Z");
  await expect(cards).toHaveCount(1);
  await expect(cards).toHaveAccessibleName(/quantity 2/);
  expect(writes).toEqual([]);
  expect((await savedDeckVersion(page, deckId)).versionId).toBe(before.versionId);
});

type PrintingSavedVersion = {
  revision: number;
  versionId: string;
  entries: { name: string; quantity: number }[];
};
const savedDeckVersion = async (page: Page, deckId: string) =>
  (await (await page.request.get(`/api/decks/${deckId}`)).json()).document.version as PrintingSavedVersion;
const deckVersionHistory = async (page: Page, deckId: string) =>
  ((await (await page.request.get(`/api/decks/${deckId}/versions`)).json()) as { versions?: unknown[] }).versions
    ?.length ?? 0;
const deckQuantities = (version: PrintingSavedVersion) =>
  Object.fromEntries(version.entries.map((entry) => [entry.name, entry.quantity]));

for (const variant of [
  { name: "pointer", edit: "pointer", close: "pointer", quantity: 3 },
  { name: "keyboard", edit: "keyboard", close: "keyboard", quantity: 4 },
] as const) {
  test(`Build card detail printing picker: Ctrl+S ${variant.name} quantity waits for the picker to close, then saves both edits once`, async ({
    page,
  }) => {
    const { deckId } = await seedDeck(page, `Build picker shortcut ${variant.name} ${randomUUID()}`, 2);
    const before = await savedDeckVersion(page, deckId);
    const historyBefore = await deckVersionHistory(page, deckId);
    const writes: string[] = [];
    page.on("request", (request) => {
      if (request.method() !== "POST") return;
      if (new URL(request.url()).pathname === `/api/decks/${deckId}/versions`) writes.push("/versions");
    });

    await page.goto(`/#decks/${deckId}`);
    await page.getByRole("button", { name: "Build mode", exact: true }).click();
    const board = page.getByRole("region", { name: "Mainboard" });
    await expect(
      board.getByRole("button", { name: /^View Fixture Art 01 card details, quantity 2/ }).first(),
    ).toBeVisible();
    // Older pending draft edit on another card: Fixture Art 02 goes from 1 to 2.
    await board
      .getByRole("button", { name: /^View Fixture Art 02 card details, quantity 1/ })
      .first()
      .focus();
    await page.keyboard.press("+");
    const unsaved = page.locator('[data-save-state="unsaved"]');
    await expect(unsaved).toBeVisible();
    await expect(
      board.getByRole("button", { name: /^View Fixture Art 02 card details, quantity 2/ }).first(),
    ).toBeVisible();

    await expect(page.locator(".deck-printing-sheet")).toHaveCount(0);
    await expect(page.locator(".build-key-help")).toHaveCount(0);
    await expect(page.locator("#settings-overlay")).not.toHaveAttribute("open", "");
    await board
      .getByRole("button", { name: /^View Fixture Art 01 card details, quantity 2/ })
      .first()
      .click({ button: "right" });
    await page
      .getByRole("menu", { name: "Fixture Art 01 actions" })
      .getByRole("menuitem", { name: "Change printing…" })
      .click();
    const sheet = page.getByRole("dialog", { name: "Change printing" });
    await expect(sheet).toBeVisible();
    await expect(page.locator(".deck-printing-sheet")).toHaveCount(1);
    const tile = sheet.locator('[data-printing-id="30000000-0000-4000-8000-000000000001"]');
    const count = tile
      .locator(".deck-printing-sheet-finish")
      .filter({ has: page.locator("strong", { hasText: /^Regular$/ }) })
      .locator(".deck-printing-count");
    await expect(count).toHaveValue("2");
    if (variant.edit === "pointer") {
      await tile.getByRole("button", { name: /^Increase Regular/ }).click();
    } else {
      await count.focus();
      await count.fill(String(variant.quantity));
      await count.press("Enter");
      await sheet.getByRole("searchbox").focus();
    }
    await expect(count).toHaveValue(String(variant.quantity));

    // Ctrl+S while the picker holds an uncommitted quantity must not write the older partial draft.
    await page.keyboard.press("Control+s");
    await page.waitForTimeout(600);
    expect(writes).toEqual([]);
    const during = await savedDeckVersion(page, deckId);
    expect(during.revision).toBe(before.revision);
    expect(during.versionId).toBe(before.versionId);
    expect(deckQuantities(during)).toEqual({ "Fixture Art 01": 2, "Fixture Art 02": 1 });
    expect(await deckVersionHistory(page, deckId)).toBe(historyBefore);
    await expect(sheet).toBeVisible();
    await expect(count).toHaveValue(String(variant.quantity));
    await expect(unsaved).toBeVisible();

    // Closing the picker applies its quantity to the Build draft without writing yet.
    if (variant.close === "pointer") {
      await sheet.getByRole("button", { name: "Close printing choices" }).click();
    } else {
      await page.keyboard.press("Escape");
    }
    await expect(sheet).toBeHidden();
    await expect(page.locator(".deck-printing-sheet")).toHaveCount(0);
    // The card's details show the draft's quantity, and opening them writes nothing.
    await board
      .getByRole("button", { name: new RegExp(`^View Fixture Art 01 card details, quantity ${variant.quantity}`) })
      .first()
      .click();
    const preview = page.locator("dialog.card-view");
    await expect(preview).toBeVisible();
    await expect(preview).toHaveAttribute("open", "");
    await expect(preview.getByLabel(`Quantity ${variant.quantity}`, { exact: true })).toBeVisible();
    await expect(unsaved).toBeVisible();
    expect(writes).toEqual([]);
    expect((await savedDeckVersion(page, deckId)).revision).toBe(before.revision);

    // Ctrl+S in the open card detail now writes both edits as exactly one revision.
    await page.keyboard.press("Control+s");
    await expect.poll(async () => (await savedDeckVersion(page, deckId)).revision).toBe(before.revision + 1);
    await expect.poll(() => writes.length).toBe(1);
    await page.waitForTimeout(500);
    expect(writes).toEqual(["/versions"]);
    const saved = await savedDeckVersion(page, deckId);
    expect(saved.versionId).not.toBe(before.versionId);
    expect(deckQuantities(saved)).toEqual({
      "Fixture Art 01": variant.quantity,
      "Fixture Art 02": 2,
    });
    expect(await deckVersionHistory(page, deckId)).toBe(historyBefore + 1);
    await expect(preview).toBeVisible();
    await expect(page.locator('[data-save-state="idle"]')).toBeVisible();

    // Reopening shows both edits in the deck and keeps the single new history entry.
    await preview.getByRole("button", { name: "Close card" }).click();
    await expect(preview).toBeHidden();
    await page.goto("/#decks");
    await page.goto(`/#decks/${deckId}`);
    await expect(board.getByRole("button", { name: /^View Fixture Art 01/ }).first()).toBeVisible();
    const toggle = page.getByRole("button", { name: "Build mode", exact: true });
    if ((await toggle.getAttribute("aria-pressed")) !== "true") await toggle.click();
    await expect(
      board
        .getByRole("button", {
          name: new RegExp(`^View Fixture Art 01 card details, quantity ${variant.quantity}`),
        })
        .first(),
    ).toBeVisible();
    await expect(
      board.getByRole("button", { name: /^View Fixture Art 02 card details, quantity 2/ }).first(),
    ).toBeVisible();
    expect(writes).toHaveLength(1);
    expect(await deckVersionHistory(page, deckId)).toBe(historyBefore + 1);
    expect(deckQuantities(await savedDeckVersion(page, deckId))).toEqual({
      "Fixture Art 01": variant.quantity,
      "Fixture Art 02": 2,
    });
  });
}
