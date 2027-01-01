import { randomUUID } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { clickBuildSave, saveBuildDraft } from "./deck-actions-helpers.js";

async function seedDeck(page: Page) {
  const health = await (await page.request.get("/api/health")).json();
  const headers = { Origin: "http://127.0.0.1:4311", "x-mtg-tool-write-token": health.writeToken };
  const created = await page.request.post("/api/decks", { headers, data: { title: `Manual save ${randomUUID()}` } });
  expect(created.ok(), await created.text()).toBe(true);
  const { document, catalogReview } = await created.json();
  const entries = [1, 2].map((index) => ({
    board: "mainboard",
    entryId: randomUUID(),
    name: `Fixture Art 0${index}`,
    quantity: 1,
    identity: { state: "known", oracleId: `40000000-0000-4000-8000-00000000000${index}` },
    printing: {
      state: "printing",
      printingId: `30000000-0000-4000-8000-00000000000${index}`,
      finish: { state: "exact", value: "nonfoil" },
    },
  }));
  const saved = await page.request.post(`/api/decks/${document.deckId}/versions`, {
    headers,
    data: {
      expectedActiveVersionId: document.version.versionId,
      expectedCatalogReview: catalogReview,
      document: { ...document, version: { ...document.version, entries } },
    },
  });
  expect(saved.ok(), await saved.text()).toBe(true);
  return document.deckId as string;
}

const savedVersion = async (page: Page, deckId: string) =>
  (await (await page.request.get(`/api/decks/${deckId}`)).json()).document.version as {
    revision: number;
    entries: { name: string; quantity: number }[];
  };
const quantityOf = (version: Awaited<ReturnType<typeof savedVersion>>, name: string) =>
  version.entries.find((entry) => entry.name === name)?.quantity;
const historyCount = async (page: Page, deckId: string) =>
  ((await (await page.request.get(`/api/decks/${deckId}/versions`)).json()) as { versions?: unknown[] }).versions
    ?.length ?? 0;
const traceSaves = (page: Page, deckId: string) => {
  const posts: string[] = [];
  page.on("request", (request) => {
    if (request.method() !== "POST") return;
    const path = new URL(request.url()).pathname;
    if (path === `/api/decks/${deckId}/versions`) posts.push(path);
  });
  return posts;
};

const toggle = (page: Page) => page.getByRole("button", { name: "Build mode", exact: true });
const dialog = (page: Page) => page.getByRole("dialog", { name: "Unsaved changes" });

/** Adds one copy of Fixture Art 01 through its context menu: one draft edit, no save. */
async function addCopy(page: Page) {
  await page
    .getByRole("region", { name: "Mainboard" })
    .getByRole("button", { name: /View Fixture Art 01 card details, quantity/ })
    .first()
    .press("Shift+F10");
  await page.getByRole("menuitem", { name: "+ Quantity", exact: true }).click();
  await expect(page.locator('[data-save-state="unsaved"]')).toBeVisible();
}

/** Waits for the deck's cards, and turns Build mode on unless it already is. */
async function enterBuild(page: Page) {
  const card = page.getByRole("region", { name: "Mainboard" }).getByRole("button", { name: /View Fixture Art 01/ });
  await expect(card.first()).toBeVisible();
  if ((await toggle(page).getAttribute("aria-pressed")) !== "true") await toggle(page).click();
  await expect(page.getByRole("toolbar", { name: "Build controls" })).toBeVisible();
}

async function openDirtyDeck(page: Page) {
  // Focusing a row below the fold scrolls smoothly, and a scroll closes the menu the next key opens.
  await page.emulateMedia({ reducedMotion: "reduce" });
  const deckId = await seedDeck(page);
  await page.goto(`/#decks/${deckId}`);
  await enterBuild(page);
  return deckId;
}

test("build mode keeps edits as a draft and one Save writes exactly one revision @mobile", async ({ page }) => {
  const deckId = await openDirtyDeck(page);
  const before = await savedVersion(page, deckId);
  const save = page.getByRole("toolbar", { name: "Build controls" }).getByRole("button", { name: "Save", exact: true });
  await expect(save).toBeDisabled();

  await addCopy(page);
  await addCopy(page);
  await expect(save).toBeEnabled();
  // Give the old debounce time to fire: nothing is written without Save.
  await page.waitForTimeout(1500);
  expect((await savedVersion(page, deckId)).revision).toBe(before.revision);

  await saveBuildDraft(page);
  await expect.poll(async () => (await savedVersion(page, deckId)).revision).toBe(before.revision + 1);
  expect(quantityOf(await savedVersion(page, deckId), "Fixture Art 01")).toBe(3);
});

test("one Save writes one revision when an edit is made while it is saving", async ({ page }) => {
  const deckId = await openDirtyDeck(page);
  const before = await savedVersion(page, deckId);
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let posts = 0;
  await page.route(`**/api/decks/${deckId}/versions`, async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    posts += 1;
    await held;
    await route.continue();
  });

  await addCopy(page);
  await clickBuildSave(page);
  await expect(page.locator('[data-save-state="saving"]')).toBeVisible();
  await page
    .getByRole("region", { name: "Mainboard" })
    .getByRole("button", { name: /View Fixture Art 01 card details, quantity/ })
    .first()
    .press("Shift+F10");
  await page.getByRole("menuitem", { name: "+ Quantity", exact: true }).click();
  release();
  await expect(page.locator('[data-save-state="unsaved"]')).toHaveText("Unsaved changes");
  await expect.poll(async () => (await savedVersion(page, deckId)).revision).toBe(before.revision + 1);
  expect(quantityOf(await savedVersion(page, deckId), "Fixture Art 01")).toBe(2);
  await page.waitForTimeout(500);
  expect(posts).toBe(1);
});

test("Ctrl+S saves the draft", async ({ page }) => {
  const deckId = await openDirtyDeck(page);
  const before = await savedVersion(page, deckId);
  await addCopy(page);
  await page.keyboard.press("Control+S");
  await expect.poll(async () => (await savedVersion(page, deckId)).revision).toBe(before.revision + 1);
});

test("the back arrow asks first: Keep editing, Leave without saving and Save @mobile", async ({ page }) => {
  const deckId = await openDirtyDeck(page);
  const before = await savedVersion(page, deckId);
  const back = page.getByRole("button", { name: "Back to decks", exact: true });

  await addCopy(page);
  await back.click();
  await expect(dialog(page)).toBeVisible();
  const box = async (name: string) => (await dialog(page).getByRole("button", { name, exact: true }).boundingBox())!;
  const [leaveBox, saveBox, keepBox] = [
    await box("Leave without saving"),
    await box("Save"),
    await box("Keep editing"),
  ] as const;
  // Side by side on desktop, stacked on mobile: Keep editing is last either way.
  expect(keepBox.y * 10000 + keepBox.x).toBeGreaterThan(saveBox.y * 10000 + saveBox.x);
  expect(saveBox.y * 10000 + saveBox.x).toBeGreaterThan(leaveBox.y * 10000 + leaveBox.x);
  await page.keyboard.press("Escape");
  await expect(dialog(page)).toBeHidden();
  await expect(page).toHaveURL(new RegExp(`#decks/${deckId}$`));
  await expect(page.locator('[data-save-state="unsaved"]')).toBeVisible();

  await back.click();
  await dialog(page).getByRole("button", { name: "Leave without saving" }).click();
  await expect(page).toHaveURL(/#decks$/);
  expect((await savedVersion(page, deckId)).revision).toBe(before.revision);

  await page.goto(`/#decks/${deckId}`);
  await enterBuild(page);
  await addCopy(page);
  await back.click();
  await dialog(page).getByRole("button", { name: "Save", exact: true }).click();
  await expect(page).toHaveURL(/#decks$/);
  expect((await savedVersion(page, deckId)).revision).toBe(before.revision + 1);
});

test("the Build toggle and other navigation ask while dirty and stay silent when clean @mobile", async ({ page }) => {
  const deckId = await openDirtyDeck(page);

  // Clean: leaving Build mode and navigating away never prompts.
  await toggle(page).click();
  await expect(dialog(page)).toBeHidden();
  await toggle(page).click();

  await addCopy(page);
  await toggle(page).click();
  await expect(dialog(page)).toBeVisible();
  await dialog(page).getByRole("button", { name: "Keep editing" }).click();
  await expect(toggle(page)).toHaveAttribute("aria-pressed", "true");

  await page.evaluate(() => {
    window.location.hash = "#collection";
  });
  await expect(dialog(page)).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`#decks/${deckId}$`));
  await dialog(page).getByRole("button", { name: "Leave without saving" }).click();
  await expect(page).toHaveURL(/#collection/);
});

test("a failed Save keeps the draft, shows the error and can be retried @mobile", async ({ page }) => {
  const deckId = await openDirtyDeck(page);
  const before = await savedVersion(page, deckId);
  let failing = true;
  await page.route(`**/api/decks/${deckId}/versions`, (route) =>
    failing && route.request().method() === "POST"
      ? route.fulfill({ status: 500, json: { error: "Fixture save failure" } })
      : route.continue(),
  );

  await addCopy(page);
  await clickBuildSave(page);
  await expect(page.locator(".deck-save-failure")).toContainText("Fixture save failure");
  expect((await savedVersion(page, deckId)).revision).toBe(before.revision);

  // Leaving still asks, because the draft is still unsaved.
  await toggle(page).click();
  await expect(dialog(page)).toBeVisible();
  await dialog(page).getByRole("button", { name: "Keep editing" }).click();

  failing = false;
  await clickBuildSave(page);
  await expect.poll(async () => (await savedVersion(page, deckId)).revision).toBe(before.revision + 1);
  expect(quantityOf(await savedVersion(page, deckId), "Fixture Art 01")).toBe(2);
});

const wishlistLink = (page: Page) => page.getByRole("navigation").getByRole("link", { name: "Wishlist" });
const rowOf = (page: Page) =>
  page
    .getByRole("region", { name: "Mainboard" })
    .getByRole("button", { name: /View Fixture Art 01 card details, quantity/ })
    .first();
const draftQuantity = async (page: Page) =>
  Number((await rowOf(page).getAttribute("aria-label"))?.match(/quantity (\d+)/)?.[1]);

/** Reaches the deck from Home, so the Decks screen mounts after the shell's own route listener. */
async function openDirtyDeckFromHome(page: Page) {
  const deckId = await seedDeck(page);
  await page.goto("/#home");
  await page.goto(`/#decks/${deckId}`);
  await enterBuild(page);
  return deckId;
}

test("a top-nav link asks first: Keep editing keeps the draft, Leave discards it and a later ordinary + saves only itself", async ({
  page,
}) => {
  const deckId = await openDirtyDeckFromHome(page);
  const before = await savedVersion(page, deckId);
  await addCopy(page);

  await wishlistLink(page).click();
  await expect(dialog(page)).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`#decks/${deckId}$`));
  await page.keyboard.press("Escape");
  await expect(dialog(page)).toBeHidden();
  await expect(page).toHaveURL(new RegExp(`#decks/${deckId}$`));
  await expect(toggle(page)).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator('[data-save-state="unsaved"]')).toBeVisible();
  expect(await draftQuantity(page)).toBe(2);
  await page.waitForTimeout(1000);
  expect((await savedVersion(page, deckId)).revision).toBe(before.revision);

  await wishlistLink(page).click();
  await dialog(page).getByRole("button", { name: "Leave without saving" }).click();
  await expect(page).toHaveURL(/#wishlist$/);
  expect((await savedVersion(page, deckId)).revision).toBe(before.revision);

  // Reopened, the plain editor shows the saved deck, and its own + writes one copy on top of it.
  await page.goto(`/#decks/${deckId}`);
  const row = page
    .getByRole("region", { name: "Mainboard" })
    .getByRole("button", { name: /View Fixture Art 01/ })
    .first();
  await expect(row).toBeVisible();
  await expect(toggle(page)).toHaveAttribute("aria-pressed", "false");
  await page.getByRole("button", { name: "Increase Fixture Art 01 quantity" }).click();
  await expect.poll(async () => (await savedVersion(page, deckId)).revision).toBe(before.revision + 1);
  expect(quantityOf(await savedVersion(page, deckId), "Fixture Art 01")).toBe(2);
});

test("a failed Save from the leave dialog keeps the draft and the deck address; a retry writes once and then leaves", async ({
  page,
}) => {
  const deckId = await openDirtyDeckFromHome(page);
  const before = await savedVersion(page, deckId);
  let failing = true;
  let posts = 0;
  await page.route(`**/api/decks/${deckId}/versions`, (route) => {
    if (route.request().method() !== "POST") return route.continue();
    posts += 1;
    return failing ? route.fulfill({ status: 500, json: { error: "Fixture save failure" } }) : route.continue();
  });
  await addCopy(page);

  await wishlistLink(page).click();
  await dialog(page).getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.locator(".deck-save-failure")).toContainText("Fixture save failure");
  await expect(dialog(page)).toBeHidden();
  await expect(page).toHaveURL(new RegExp(`#decks/${deckId}$`));
  await expect(toggle(page)).toHaveAttribute("aria-pressed", "true");
  expect(await draftQuantity(page)).toBe(2);
  expect((await savedVersion(page, deckId)).revision).toBe(before.revision);

  failing = false;
  await wishlistLink(page).click();
  await dialog(page).getByRole("button", { name: "Save", exact: true }).click();
  await expect(page).toHaveURL(/#wishlist$/);
  expect((await savedVersion(page, deckId)).revision).toBe(before.revision + 1);
  expect(quantityOf(await savedVersion(page, deckId), "Fixture Art 01")).toBe(2);
  expect(posts).toBe(2);
});

test("several links before the answer ask once and Save still writes one revision", async ({ page }) => {
  const deckId = await openDirtyDeckFromHome(page);
  const before = await savedVersion(page, deckId);
  await addCopy(page);

  await page.evaluate(() => {
    window.location.hash = "#wishlist";
    window.location.hash = "#decks";
    window.location.hash = "#wishlist";
  });
  await expect(dialog(page)).toHaveCount(1);
  await expect(page).toHaveURL(new RegExp(`#decks/${deckId}$`));
  await page.keyboard.press("Escape");
  await expect(dialog(page)).toBeHidden();
  await expect(page).toHaveURL(new RegExp(`#decks/${deckId}$`));
  expect(await draftQuantity(page)).toBe(2);

  await page.evaluate(() => {
    window.location.hash = "#wishlist";
    window.location.hash = "#decks";
  });
  await expect(page).toHaveURL(new RegExp(`#decks/${deckId}$`));
  await dialog(page).getByRole("button", { name: "Save", exact: true }).click();
  await expect(page).toHaveURL(/#wishlist$/);
  expect((await savedVersion(page, deckId)).revision).toBe(before.revision + 1);
  expect(quantityOf(await savedVersion(page, deckId), "Fixture Art 01")).toBe(2);
});

test("switching decks and the browser Back button ask while dirty; a clean Back and Forward stay silent", async ({
  page,
}) => {
  const deckId = await openDirtyDeckFromHome(page);
  const other = await seedDeck(page);
  const before = await savedVersion(page, deckId);

  // Clean: Back and Forward never prompt.
  await page.goBack();
  await expect(page).toHaveURL(/#home$/);
  await page.goForward();
  await expect(page).toHaveURL(new RegExp(`#decks/${deckId}$`));
  await enterBuild(page);

  await addCopy(page);
  await page.evaluate((id) => {
    window.location.hash = `#decks/${id}`;
  }, other);
  await expect(dialog(page)).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`#decks/${deckId}$`));
  await dialog(page).getByRole("button", { name: "Keep editing" }).click();
  expect(await draftQuantity(page)).toBe(2);

  await page.goBack();
  await expect(dialog(page)).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`#decks/${deckId}$`));
  await page.keyboard.press("Escape");
  await expect(dialog(page)).toBeHidden();
  expect(await draftQuantity(page)).toBe(2);
  expect((await savedVersion(page, deckId)).revision).toBe(before.revision);

  await page.goBack();
  await dialog(page).getByRole("button", { name: "Save", exact: true }).click();
  await expect(page).toHaveURL(/#home$/);
  expect((await savedVersion(page, deckId)).revision).toBe(before.revision + 1);
  expect(quantityOf(await savedVersion(page, deckId), "Fixture Art 01")).toBe(2);

  // Approval retraced Back rather than pushing a hash, so Forward still reaches the deck.
  await page.goForward();
  await expect(page).toHaveURL(new RegExp(`#decks/${deckId}$`));
  await expect(dialog(page)).toBeHidden();
});

test("a second Back while the dialog is open keeps one dialog and the draft on the deck", async ({ page }) => {
  // Keep both rapid Back steps in the app, even when Chromium processes both before the first hashchange.
  await page.goto("/#decks");
  const deckId = await openDirtyDeckFromHome(page);
  const before = await savedVersion(page, deckId);
  await addCopy(page);
  await page.evaluate(() => {
    window.history.back();
    window.history.back();
  });
  await expect(dialog(page)).toBeVisible();
  await expect(dialog(page)).toHaveCount(1);
  await expect(page).toHaveURL(new RegExp(`#decks/${deckId}$`));
  // Also press Back with the first decision already visible.
  await page.goBack();
  await expect(page).toHaveURL(new RegExp(`#decks/${deckId}$`));
  await expect(dialog(page)).toHaveCount(1);
  await dialog(page).getByRole("button", { name: "Keep editing" }).click();
  await expect(dialog(page)).toBeHidden();
  expect(await draftQuantity(page)).toBe(2);
  expect((await savedVersion(page, deckId)).revision).toBe(before.revision);
  // After cancel the next Back asks again.
  await page.goBack();
  await expect(dialog(page)).toBeVisible();
});

test("the brand link asks while dirty (click and Enter); Leave takes the full reload, a clean one reloads at once", async ({
  page,
}) => {
  const deckId = await openDirtyDeckFromHome(page);
  const before = await savedVersion(page, deckId);
  const brand = page.getByRole("link", { name: "The Infinite Archive home" });
  await addCopy(page);

  await brand.click();
  await expect(dialog(page)).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`#decks/${deckId}$`));
  await dialog(page).getByRole("button", { name: "Keep editing" }).click();
  expect(await draftQuantity(page)).toBe(2);

  await brand.focus();
  await page.keyboard.press("Enter");
  await expect(dialog(page)).toBeVisible();
  await dialog(page).getByRole("button", { name: "Keep editing" }).click();

  // A modified click keeps the browser's own behaviour: no dialog.
  await brand.click({ modifiers: ["Shift"] });
  await expect(dialog(page)).toBeHidden();
  expect((await savedVersion(page, deckId)).revision).toBe(before.revision);

  await Promise.all([
    page.waitForURL((url) => !url.hash),
    brand.click().then(() => dialog(page).getByRole("button", { name: "Save", exact: true }).click()),
  ]);
  expect((await savedVersion(page, deckId)).revision).toBe(before.revision + 1);

  expect(quantityOf(await savedVersion(page, deckId), "Fixture Art 01")).toBe(2);
  await page.goto(`/#decks/${deckId}`);
  await enterBuild(page);
  await addCopy(page);
  await brand.click();
  await dialog(page).getByRole("button", { name: "Leave without saving" }).click();
  await expect(page).toHaveURL("/");
  expect((await savedVersion(page, deckId)).revision).toBe(before.revision + 1);
  expect(quantityOf(await savedVersion(page, deckId), "Fixture Art 01")).toBe(2);

  // Clean: the native full reload runs with no dialog.
  await page.goto("/#home");
  await Promise.all([page.waitForNavigation(), brand.click()]);
  await expect(dialog(page)).toBeHidden();
});

test("opening and closing Settings keeps the dirty draft; leaving from Settings still asks", async ({ page }) => {
  const deckId = await openDirtyDeckFromHome(page);
  const before = await savedVersion(page, deckId);
  await addCopy(page);

  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await expect(page.locator("#settings-overlay")).toBeVisible();
  await expect(dialog(page)).toBeHidden();
  await page.keyboard.press("Escape");
  await expect(page.locator("#settings-overlay")).toBeHidden();
  await expect(page).toHaveURL(new RegExp(`#decks/${deckId}$`));
  await expect(toggle(page)).toHaveAttribute("aria-pressed", "true");
  expect(await draftQuantity(page)).toBe(2);
  expect((await savedVersion(page, deckId)).revision).toBe(before.revision);

  // A top-nav link used while Settings is open is still guarded and returns to Settings on Keep editing.
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.evaluate(() => {
    window.location.hash = "#wishlist";
  });
  await expect(dialog(page)).toBeVisible();
  await dialog(page).getByRole("button", { name: "Keep editing" }).click();
  await expect(page).toHaveURL(/#settings/);
  await page.keyboard.press("Escape");
  await expect(page).toHaveURL(new RegExp(`#decks/${deckId}$`));
  expect(await draftQuantity(page)).toBe(2);
});

test("Ctrl+S writes nothing behind Help or Settings and saves once after both close", async ({ page }) => {
  const deckId = await openDirtyDeck(page);
  const before = await savedVersion(page, deckId);
  const historyBefore = await historyCount(page, deckId);
  const posts = traceSaves(page, deckId);
  const unsaved = page.locator('[data-save-state="unsaved"]');

  await addCopy(page);

  // Actual DOM: Settings is always mounted but closed; Help is mounted only while open.
  const settings = page.locator("#settings-overlay");
  await expect(settings).toHaveCount(1);
  await expect(settings).not.toHaveAttribute("open", "");
  await expect(page.locator(".build-key-help")).toHaveCount(0);

  await page.getByRole("button", { name: "Keyboard shortcuts", exact: true }).click();
  const help = page.getByRole("dialog", { name: "Keyboard shortcuts" });
  await expect(help).toBeVisible();
  await expect(help).toHaveClass(/\bbuild-key-help\b/);
  await expect(help).toHaveAttribute("open", "");
  await page.keyboard.press("Control+s");
  await page.waitForTimeout(600);
  expect(posts).toEqual([]);
  expect((await savedVersion(page, deckId)).revision).toBe(before.revision);
  expect(await historyCount(page, deckId)).toBe(historyBefore);
  await expect(help).toBeVisible();
  await expect(unsaved).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(help).toBeHidden();
  await expect(page.locator(".build-key-help")).toHaveCount(0);

  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await expect(settings).toBeVisible();
  await expect(settings).toHaveAttribute("open", "");
  await page.keyboard.press("Control+s");
  await page.waitForTimeout(600);
  expect(posts).toEqual([]);
  expect((await savedVersion(page, deckId)).revision).toBe(before.revision);
  expect(await historyCount(page, deckId)).toBe(historyBefore);
  await expect(settings).toBeVisible();
  await expect(unsaved).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(settings).toBeHidden();
  await expect(settings).not.toHaveAttribute("open", "");
  await expect(unsaved).toBeVisible();

  await page.keyboard.press("Control+s");
  await expect.poll(async () => (await savedVersion(page, deckId)).revision).toBe(before.revision + 1);
  await expect.poll(() => posts.length).toBe(1);
  await page.waitForTimeout(600);
  expect(posts).toEqual([`/api/decks/${deckId}/versions`]);
  expect(await historyCount(page, deckId)).toBe(historyBefore + 1);
  expect(quantityOf(await savedVersion(page, deckId), "Fixture Art 01")).toBe(2);

  // Reopening shows the saved revision and leaves the new history entry at exactly one.
  await page.goto("/#decks");
  await page.goto(`/#decks/${deckId}`);
  await enterBuild(page);
  await expect(
    page
      .getByRole("region", { name: "Mainboard" })
      .getByRole("button", { name: /View Fixture Art 01 card details, quantity 2/ })
      .first(),
  ).toBeVisible();
  expect((await savedVersion(page, deckId)).revision).toBe(before.revision + 1);
  expect(await historyCount(page, deckId)).toBe(historyBefore + 1);
  expect(posts).toHaveLength(1);
});

// Recovery after a failed write (#1669): the draft survives, and nothing stale is ever resent.
const headersFor = async (page: Page) => {
  const health = await (await page.request.get("/api/health")).json();
  return { Origin: "http://127.0.0.1:4311", "x-mtg-tool-write-token": health.writeToken };
};
type Entry = { name: string; quantity: number };
/** Another writer saves a new revision of the deck behind the open draft, with the current guards. */
async function otherWriter(page: Page, deckId: string, change: (entries: Entry[]) => void) {
  const current = await (await page.request.get(`/api/decks/${deckId}`)).json();
  const entries = structuredClone(current.document.version.entries) as Entry[];
  change(entries);
  const saved = await page.request.post(`/api/decks/${deckId}/versions`, {
    headers: await headersFor(page),
    data: {
      expectedActiveVersionId: current.document.version.versionId,
      expectedCatalogReview: current.catalogReview,
      document: { ...current.document, version: { ...current.document.version, entries } },
    },
  });
  expect(saved.ok(), await saved.text()).toBe(true);
}
const setQuantity = (name: string, quantity: number) => (entries: Entry[]) => {
  entries.find((entry) => entry.name === name)!.quantity = quantity;
};
const versionById = async (page: Page, deckId: string, versionId: string) =>
  (await (await page.request.get(`/api/decks/${deckId}/versions/${versionId}`)).json()).document.version as {
    revision: number;
    entries: Entry[];
  };
const headId = async (page: Page, deckId: string) =>
  (await (await page.request.get(`/api/decks/${deckId}`)).json()).document.version.versionId as string;
const failureBar = (page: Page) => page.locator(".deck-save-failure");
const rowQuantity = async (page: Page, name: string) =>
  Number(
    (
      await page
        .getByRole("region", { name: "Mainboard" })
        .getByRole("button", { name: new RegExp(`View ${name} card details, quantity`) })
        .first()
        .getAttribute("aria-label")
    )?.match(/quantity (\d+)/)?.[1],
  );

test("two writers: a stale draft is kept for review, never resent by any entry point, and Discard loads the latest head", async ({
  page,
}) => {
  const deckId = await openDirtyDeck(page);
  const before = await savedVersion(page, deckId);
  const originalId = await headId(page, deckId);
  const historyBefore = await historyCount(page, deckId);
  const posts = traceSaves(page, deckId);

  await addCopy(page);
  await otherWriter(page, deckId, setQuantity("Fixture Art 02", 3));
  await clickBuildSave(page);

  await expect(failureBar(page)).toContainText(`saved elsewhere (revision ${before.revision + 1})`);
  await expect(failureBar(page).getByRole("button", { name: "Retry" })).toHaveCount(0);
  expect(posts).toHaveLength(1);
  expect(await draftQuantity(page)).toBe(2);

  // Ctrl+S, Save and the leave dialog's Save each check only; none writes the stale draft.
  await page.keyboard.press("Control+s");
  await clickBuildSave(page);
  await toggle(page).click();
  await dialog(page).getByRole("button", { name: "Save", exact: true }).click();
  await page.waitForTimeout(600);
  expect(posts).toHaveLength(1);
  expect(await historyCount(page, deckId)).toBe(historyBefore + 1);
  if (await dialog(page).isVisible()) await dialog(page).getByRole("button", { name: "Keep editing" }).click();
  await expect(toggle(page)).toHaveAttribute("aria-pressed", "true");
  expect(await draftQuantity(page)).toBe(2);

  // The review is the draft's delta against its own base, next to the latest revision.
  await failureBar(page).getByRole("button", { name: "Review changes" }).click();
  const review = page.getByRole("region", { name: "Your unsaved changes" });
  await expect(review).toContainText(`Your changes since revision ${before.revision}`);
  await expect(review).toContainText(`the latest saved revision is ${before.revision + 1}`);
  await expect(review.getByRole("listitem")).toHaveText(["Fixture Art 01 +1"]);

  // A second concurrent change is followed by the next read-only check, still without a write.
  await otherWriter(page, deckId, setQuantity("Fixture Art 02", 4));
  await failureBar(page).getByRole("button", { name: "Review changes" }).click();
  await failureBar(page).getByRole("button", { name: "Review changes" }).click();
  await expect(failureBar(page)).toContainText(`saved elsewhere (revision ${before.revision + 2})`);
  await expect(page.getByRole("region", { name: "Your unsaved changes" })).toContainText(
    `the latest saved revision is ${before.revision + 2}`,
  );
  expect(posts).toHaveLength(1);

  await failureBar(page).getByRole("button", { name: "Discard", exact: true }).click();
  await expect(failureBar(page)).toBeHidden();
  await expect.poll(() => rowQuantity(page, "Fixture Art 02")).toBe(4);
  expect(await draftQuantity(page)).toBe(1);
  const latest = await savedVersion(page, deckId);
  expect(latest.revision).toBe(before.revision + 2);
  expect(quantityOf(latest, "Fixture Art 01")).toBe(1);
  expect(await historyCount(page, deckId)).toBe(historyBefore + 2);
  expect(quantityOf(await versionById(page, deckId, originalId), "Fixture Art 02")).toBe(1);
  expect(posts).toHaveLength(1);
});

test("a dropped response with newer edits in flight: the earlier save is adopted once, the newer edit waits for Retry", async ({
  page,
}) => {
  const deckId = await openDirtyDeck(page);
  const before = await savedVersion(page, deckId);
  const historyBefore = await historyCount(page, deckId);
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const { promise: oldHistoryHeld, resolve: releaseOldHistory } = Promise.withResolvers<void>();
  type HistorySummary = { activeId: string; count: number };
  const { promise: oldHistory, resolve: readOldHistory } = Promise.withResolvers<HistorySummary>();
  const { promise: freshHistory, resolve: freshHistoryDone } = Promise.withResolvers<HistorySummary>();
  let posts = 0;
  let postSaveGets = 0;
  await page.route(`**/api/decks/${deckId}/versions`, async (route) => {
    if (route.request().method() === "POST") {
      posts += 1;
      if (posts !== 1) return route.continue(); // explicit Retry writes directly
      await route.fetch(); // the server commits; the browser never hears about it
      await held;
      return route.fulfill({ status: 503, json: { error: "Save response unavailable" } });
    }
    if (posts === 0) return route.continue();
    postSaveGets += 1;
    const response = await route.fetch();
    const body = (await response.json()) as {
      versions: { versionId: string; revision: number; active: boolean }[];
    };
    const summary = {
      activeId: body.versions.find((version) => version.active)?.versionId ?? "",
      count: body.versions.length,
    };
    if (postSaveGets === 1) {
      // The adopted save's history read: take its old reply before the retry, but hold it unanswered.
      readOldHistory(summary);
      await oldHistoryHeld;
      return route.fulfill({ response });
    }
    await route.fulfill({ response });
    freshHistoryDone(summary);
  });

  await addCopy(page);
  await clickBuildSave(page);
  await expect(page.locator('[data-save-state="saving"]')).toBeVisible();
  await rowOf(page).press("Shift+F10");
  await page.getByRole("menuitem", { name: "+ Quantity", exact: true }).click();
  release();

  await expect(failureBar(page)).toContainText("Your earlier save went through");
  await expect(failureBar(page)).toContainText("Changes made since are still here");
  expect(await draftQuantity(page)).toBe(3);
  await page.waitForTimeout(600);
  expect(posts).toBe(1);
  const adopted = await savedVersion(page, deckId);
  expect(adopted.revision).toBe(before.revision + 1);
  expect(quantityOf(adopted, "Fixture Art 01")).toBe(2);
  const adoptedId = await headId(page, deckId);
  expect(await oldHistory).toEqual({ activeId: adoptedId, count: historyBefore + 1 });

  // The newer edit goes on top of the adopted revision, once, and the adopted revision stays as it was.
  await failureBar(page).getByRole("button", { name: "Retry" }).click();
  await expect(failureBar(page)).toBeHidden();
  await expect.poll(async () => (await savedVersion(page, deckId)).revision).toBe(before.revision + 2);
  expect(quantityOf(await savedVersion(page, deckId), "Fixture Art 01")).toBe(3);
  expect(posts).toBe(2);
  expect(await historyCount(page, deckId)).toBe(historyBefore + 2);
  expect(quantityOf(await versionById(page, deckId, adoptedId), "Fixture Art 01")).toBe(2);

  // The retry's fresh history read finishes with the newest active revision.
  const retriedId = await headId(page, deckId);
  expect(await freshHistory).toEqual({ activeId: retriedId, count: historyBefore + 2 });
  const historySelect = page.locator("#deck-version-history");
  await page.locator(".deck-history-disclosure summary").click();
  await expect(historySelect.locator("option")).toHaveCount(historyBefore + 2);
  await expect(historySelect).toHaveValue(retriedId);
  await expect(historySelect.locator(`option[value="${retriedId}"]`)).toContainText(
    `Change ${before.revision + 2} · current`,
  );

  // Release the adopted save's late history reply: it must not replace the retry's newer history.
  const lateResponse = page.waitForResponse(`**/api/decks/${deckId}/versions`);
  releaseOldHistory();
  await (await lateResponse).finished();
  await page.evaluate(
    () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
  );
  await expect(historySelect.locator("option")).toHaveCount(historyBefore + 2);
  await expect(historySelect).toHaveValue(retriedId);
  await expect(historySelect.locator(`option[value="${retriedId}"]`)).toContainText(
    `Change ${before.revision + 2} · current`,
  );
  await expect(historySelect.locator(`option[value="${adoptedId}"]`)).not.toContainText("current");
  expect(posts).toBe(2);
  expect((await savedVersion(page, deckId)).revision).toBe(before.revision + 2);
});

test("a dropped response then another writer: the draft is not adopted and not resent", async ({ page }) => {
  const deckId = await openDirtyDeck(page);
  const before = await savedVersion(page, deckId);
  const historyBefore = await historyCount(page, deckId);
  let posts = 0;
  await page.route(`**/api/decks/${deckId}/versions`, async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    posts += 1;
    if (posts !== 1) return route.continue();
    await route.fetch(); // our write commits as revision N+1 ...
    await otherWriter(page, deckId, setQuantity("Fixture Art 02", 3)); // ... then someone else writes N+2
    return route.fulfill({ status: 503, json: { error: "Save response unavailable" } });
  });
  await addCopy(page);
  await clickBuildSave(page);
  // The head is no longer the exact successor of the base, so it is a conflict, never an adopted save.
  await expect(failureBar(page)).toContainText(`saved elsewhere (revision ${before.revision + 2})`);
  await expect(failureBar(page).getByRole("button", { name: "Retry" })).toHaveCount(0);
  await page.keyboard.press("Control+s");
  await page.waitForTimeout(600);
  expect(posts).toBe(1);
  expect(await historyCount(page, deckId)).toBe(historyBefore + 2);
  expect(await draftQuantity(page)).toBe(2);
});

test("a transient failure still offers Retry and Discard; Discard shows the saved deck", async ({ page }) => {
  const deckId = await openDirtyDeck(page);
  const before = await savedVersion(page, deckId);
  await page.route(`**/api/decks/${deckId}/versions`, (route) =>
    route.request().method() === "POST"
      ? route.fulfill({ status: 500, json: { error: "Fixture save failure" } })
      : route.continue(),
  );
  await addCopy(page);
  await clickBuildSave(page);
  await expect(failureBar(page)).toContainText("Fixture save failure");
  await expect(failureBar(page)).toContainText("Your edits are still here.");
  await expect(failureBar(page).getByRole("button", { name: "Retry" })).toBeVisible();
  await failureBar(page).getByRole("button", { name: "Discard", exact: true }).click();
  await expect(failureBar(page)).toBeHidden();
  await expect.poll(() => draftQuantity(page)).toBe(1);
  expect((await savedVersion(page, deckId)).revision).toBe(before.revision);
});

/**
 * The isolated store has no catalog lease, so decks carry no catalog review. This stands one in at the network edge,
 * enforced like the server's guard: a write bound to an older review is refused with the real 409 message.
 */
async function bindCatalogReview(page: Page) {
  const review = {
    version: 1,
    storeId: "fixture-store",
    generationId: "fixture-generation",
    dependencySetId: "a".repeat(64),
    activationSequence: "1",
    referenceEpoch: "1",
    gateRevision: "1",
    sourceSnapshotId: "fixture-source",
  };
  const submitted: string[] = [];
  await page.route(/\/api\/decks\/[0-9a-f-]{36}(\/versions)?$/, async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (request.method() === "POST" && path.endsWith("/versions")) {
      const sent = request.postDataJSON().expectedCatalogReview as typeof review;
      submitted.push(sent.referenceEpoch);
      if (sent.referenceEpoch !== review.referenceEpoch || sent.generationId !== review.generationId)
        return route.fulfill({
          status: 409,
          json: { error: "Catalog or user state changed after preview; review again" },
        });
    } else if (request.method() !== "GET" || path.endsWith("/versions")) return route.continue();
    const response = await route.fetch();
    return route.fulfill({ response, json: { ...(await response.json()), catalogReview: { ...review } } });
  });
  return {
    submitted,
    /** What saving another deck or a wishlist does to the binding: the deck head and the card data stay. */
    moveOn: () => {
      review.referenceEpoch = String(Number(review.referenceEpoch) + 1);
    },
    /** What a card update does to the binding. */
    updateCards: () => {
      review.generationId = "updated-generation";
      review.referenceEpoch = String(Number(review.referenceEpoch) + 1);
    },
  };
}

test("another saved change in between: the build saves without asking (#1933)", async ({ page }) => {
  const binding = await bindCatalogReview(page);
  const deckId = await openDirtyDeck(page);
  const before = await savedVersion(page, deckId);
  await addCopy(page);
  binding.moveOn();
  await clickBuildSave(page);
  await expect.poll(async () => (await savedVersion(page, deckId)).revision).toBe(before.revision + 1);
  expect(quantityOf(await savedVersion(page, deckId), "Fixture Art 01")).toBe(2);
  expect(binding.submitted).toEqual(["1", "2"]);
  await expect(failureBar(page)).toBeHidden();
});

test("same head, updated card data: only the explicit retry rebinds; a deck opened afterwards saves normally", async ({
  page,
}) => {
  const binding = await bindCatalogReview(page);
  const deckId = await openDirtyDeck(page);
  const before = await savedVersion(page, deckId);
  const posts = traceSaves(page, deckId);
  await addCopy(page);
  binding.updateCards();
  await clickBuildSave(page);

  await expect(failureBar(page)).toContainText("The card data changed since you started editing");
  expect(posts).toHaveLength(1);
  expect((await savedVersion(page, deckId)).revision).toBe(before.revision);
  expect(await draftQuantity(page)).toBe(2);
  // Ctrl+S and Save only recheck; the draft is not replayed against the new binding.
  await page.keyboard.press("Control+s");
  await clickBuildSave(page);
  await page.waitForTimeout(600);
  expect(posts).toHaveLength(1);

  await failureBar(page).getByRole("button", { name: "Retry on current catalog" }).click();
  await expect.poll(async () => (await savedVersion(page, deckId)).revision).toBe(before.revision + 1);
  expect(quantityOf(await savedVersion(page, deckId), "Fixture Art 01")).toBe(2);
  expect(posts).toHaveLength(2);
  expect(binding.submitted).toEqual(["1", "2"]);
  await expect(failureBar(page)).toBeHidden();

  // Control: the binding moved before this deck was opened, so its first Save needs no retry.
  binding.moveOn();
  const control = await seedDeck(page);
  await page.goto(`/#decks/${control}`);
  await enterBuild(page);
  const controlBefore = await savedVersion(page, control);
  await addCopy(page);
  await saveBuildDraft(page);
  await expect.poll(async () => (await savedVersion(page, control)).revision).toBe(controlBefore.revision + 1);
  expect(binding.submitted).toEqual(["1", "2", "3"]);
  await expect(failureBar(page)).toBeHidden();
});

test("a dirty draft labels the header price with the saved revision, hides saved-only stats and passes axe (#1674)", async ({
  page,
}) => {
  // The Fixture Art cards carry no price, and an unavailable price hides the header's price segment and its label.
  await page.route("**/api/decks/*/versions/*/facts", async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    const priceSummary = { state: "complete", amount: "2.00", currency: "USD", pricedQuantity: 2, totalQuantity: 2 };
    return route.fulfill({ response, json: { ...body, priceSummary } });
  });
  const deckId = await openDirtyDeck(page);
  const before = await savedVersion(page, deckId);
  const summary = page.getByRole("region", { name: "Deck validation summary" });
  await addCopy(page);
  await expect(summary).toContainText(`Saved revision ${before.revision}`);
  await expect(summary.locator(".deck-validation-bracket, .deck-bracket-help")).toHaveCount(0);
  await expect(page.locator(".build-stats-section")).toContainText(`Saved revision ${before.revision}`);
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
  await saveBuildDraft(page);
  await expect(summary).not.toContainText("Saved revision");
  // The save refetches facts; let that handler finish before teardown disposes its response (#1785).
  await page.unrouteAll({ behavior: "wait" });
});
