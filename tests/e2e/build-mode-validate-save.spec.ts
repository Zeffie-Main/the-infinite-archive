import { randomUUID } from "node:crypto";
import { expect, type Page, test } from "@playwright/test";
import { clickBuildSave } from "./deck-actions-helpers.js";

// #1673: Validate checks a saved version; it never writes a Build draft on its own (#1188 manual save).

const headersFor = async (page: Page) => {
  const health = await (await page.request.get("/api/health")).json();
  return { Origin: "http://127.0.0.1:4311", "x-mtg-tool-write-token": health.writeToken };
};

/** A saved deck of `playable` playable cards: Partner Test as Commander plus Islands. */
async function seedDeck(page: Page, playable: number) {
  const headers = await headersFor(page);
  const created = await page.request.post("/api/decks", { headers, data: { title: `Validate save ${randomUUID()}` } });
  expect(created.ok(), await created.text()).toBe(true);
  const { document, catalogReview } = await created.json();
  const entries = [
    {
      entryId: randomUUID(),
      name: "Partner Test",
      board: "commander",
      quantity: 1,
      identity: { state: "known", oracleId: "40000000-0000-4000-8000-000000000022" },
      printing: { state: "unlocked" },
    },
    {
      entryId: randomUUID(),
      name: "Island",
      board: "mainboard",
      quantity: playable - 1,
      identity: { state: "known", oracleId: "50000000-0000-4000-8000-000000000001" },
      printing: { state: "unlocked" },
    },
  ];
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

type Saved = { revision: number; versionId: string; entries: { name: string; quantity: number }[] };
const savedVersion = async (page: Page, deckId: string) =>
  (await (await page.request.get(`/api/decks/${deckId}`)).json()).document.version as Saved;
const history = async (page: Page, deckId: string) =>
  ((await (await page.request.get(`/api/decks/${deckId}/versions`)).json()) as { versions?: unknown[] }).versions
    ?.length;
const islands = (version: Saved) => version.entries.find((entry) => entry.name === "Island")?.quantity;

/** Every save and validation request the page makes for this deck, in order: the actual count and sequence. */
function traceWrites(page: Page, deckId: string) {
  const writes: string[] = [];
  page.on("request", (request) => {
    if (request.method() !== "POST" || !request.url().includes(`/api/decks/${deckId}/`)) return;
    const url = new URL(request.url());
    if (url.pathname.endsWith("/versions")) writes.push("save");
    else if (url.pathname.endsWith("/validation")) writes.push(`validate ${url.searchParams.get("versionId")}`);
  });
  return writes;
}

const toggle = (page: Page) => page.getByRole("button", { name: "Build mode", exact: true });
const validate = (page: Page) => page.getByRole("button", { name: "Validate", exact: true });
const dialog = (page: Page) => page.getByRole("dialog", { name: "Save and validate?" });
const summary = (page: Page) => page.getByRole("region", { name: "Deck validation summary" });
const islandRow = (page: Page) =>
  page
    .getByRole("region", { name: "Mainboard" })
    .getByRole("button", { name: /View Island card details, quantity/ })
    .first();
const draftIslands = async (page: Page) =>
  Number((await islandRow(page).getAttribute("aria-label"))?.match(/quantity (\d+)/)?.[1]);

async function openBuild(page: Page, deckId: string) {
  await page.goto(`/#decks/${deckId}`);
  await expect(page.getByRole("button", { name: "Increase Island quantity" })).toBeVisible();
  if ((await toggle(page).getAttribute("aria-pressed")) !== "true") await toggle(page).click();
  await expect(page.getByRole("toolbar", { name: "Build controls" })).toBeVisible();
  await expect(islandRow(page)).toBeVisible();
}

/** One draft edit through the row's own + control: no save. */
async function addIsland(page: Page, { unsaved = true } = {}) {
  await page.getByRole("button", { name: "Add one Island", exact: true }).first().click();
  if (unsaved) await expect(page.locator('[data-save-state="unsaved"]')).toBeVisible();
}

test("Validate on a dirty draft asks first; Cancel and Escape write nothing, keep the draft and return focus", async ({
  page,
}) => {
  const deckId = await seedDeck(page, 100);
  const before = await savedVersion(page, deckId);
  const states = await history(page, deckId);
  await openBuild(page, deckId);
  const writes = traceWrites(page, deckId);
  await addIsland(page);
  expect(await draftIslands(page)).toBe(100);
  await page.waitForTimeout(1500);

  await validate(page).focus();
  await page.keyboard.press("Enter");
  await expect(dialog(page)).toBeVisible();
  // The safe choice is focused first.
  await expect(dialog(page).getByRole("button", { name: "Cancel" })).toBeFocused();
  await page.keyboard.press("Control+s");
  await expect(dialog(page).getByRole("button", { name: "Cancel" })).toBeFocused();
  expect(writes).toEqual([]);
  await dialog(page).getByRole("button", { name: "Cancel" }).click();
  await expect(dialog(page)).toBeHidden();
  await expect(validate(page)).toBeFocused();

  await page.keyboard.press("Enter");
  await expect(dialog(page)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog(page)).toBeHidden();
  await expect(validate(page)).toBeFocused();

  expect(writes).toEqual([]);
  expect(await draftIslands(page)).toBe(100);
  await expect(page.locator('[data-save-state="unsaved"]')).toBeVisible();
  const after = await savedVersion(page, deckId);
  expect(after.versionId).toBe(before.versionId);
  expect(await history(page, deckId)).toBe(states);
});

test("Save and validate writes the draft once, then checks that exact saved revision once (100 and 101 cards)", async ({
  page,
}) => {
  const deckId = await seedDeck(page, 99);
  const before = await savedVersion(page, deckId);
  const states = await history(page, deckId);
  await openBuild(page, deckId);
  const writes = traceWrites(page, deckId);

  // 100 cards: a legal deck.
  await addIsland(page);
  await validate(page).click();
  await dialog(page).getByRole("button", { name: "Save and validate" }).click();
  await expect(summary(page).locator(".deck-validation-state--valid")).toHaveText("Legal");
  const saved100 = await savedVersion(page, deckId);
  expect(saved100.revision).toBe(before.revision + 1);
  expect(islands(saved100)).toBe(99);
  expect(writes).toEqual(["save", `validate ${saved100.versionId}`]);
  expect(await history(page, deckId)).toBe((states ?? 0) + 1);
  // Focus is not lost to the page when the Validate button goes away.
  await expect(page.locator(".deck-validation-saved")).toBeFocused();

  // 101 cards: the explicit Save of a deck that fails validation still happens, and says so.
  writes.length = 0;
  await addIsland(page);
  await validate(page).click();
  await dialog(page).getByRole("button", { name: "Save and validate" }).click();
  await expect(summary(page).locator(".deck-validation-state--invalid")).toContainText("Not legal");
  const saved101 = await savedVersion(page, deckId);
  expect(saved101.revision).toBe(before.revision + 2);
  expect(islands(saved101)).toBe(100);
  expect(writes).toEqual(["save", `validate ${saved101.versionId}`]);

  // Reopening the deck shows the saved history and quantities, with no new writes.
  writes.length = 0;
  await page.goto("/#decks");
  await page.goto(`/#decks/${deckId}`);
  await expect(page.getByRole("button", { name: "Edit Island quantity" })).toHaveText("100");
  expect((await savedVersion(page, deckId)).versionId).toBe(saved101.versionId);
  expect(writes).toEqual([]);
});

test("a deck that is already saved validates without a prompt or a write", async ({ page }) => {
  const deckId = await seedDeck(page, 100);
  const before = await savedVersion(page, deckId);
  await openBuild(page, deckId);
  const writes = traceWrites(page, deckId);
  await validate(page).click();
  await expect(dialog(page)).toBeHidden();
  await expect(summary(page).locator(".deck-validation-state--valid")).toHaveText("Legal");
  expect(writes).toEqual([`validate ${before.versionId}`]);
  expect((await savedVersion(page, deckId)).versionId).toBe(before.versionId);
});

test("99 cards offers no Validate; the draft stays unsaved until Save", async ({ page }) => {
  const deckId = await seedDeck(page, 99);
  await openBuild(page, deckId);
  const writes = traceWrites(page, deckId);
  await expect(validate(page)).toHaveCount(0);
  await addIsland(page);
  await expect(validate(page)).toBeVisible();
  await page.getByRole("button", { name: "Remove one Island", exact: true }).first().click();
  await expect(validate(page)).toHaveCount(0);
  expect(writes).toEqual([]);
});

test("a failed Save checks nothing, keeps the draft and the failure bar, and Retry through Save and validate writes once", async ({
  page,
}) => {
  const deckId = await seedDeck(page, 99);
  const before = await savedVersion(page, deckId);
  await openBuild(page, deckId);
  let failing = true;
  await page.route(`**/api/decks/${deckId}/versions`, (route) =>
    failing && route.request().method() === "POST"
      ? route.fulfill({ status: 500, json: { error: "Fixture save failure" } })
      : route.continue(),
  );
  const writes = traceWrites(page, deckId);
  await addIsland(page);
  await validate(page).click();
  await dialog(page).getByRole("button", { name: "Save and validate" }).click();
  await expect(page.locator(".deck-save-failure")).toContainText("Fixture save failure");
  expect(writes).toEqual(["save"]);
  expect((await savedVersion(page, deckId)).versionId).toBe(before.versionId);
  expect(await draftIslands(page)).toBe(99);

  // The kept edits still need consent: Validate asks again, and a successful retry validates the new revision.
  failing = false;
  writes.length = 0;
  await expect(validate(page)).toBeVisible();
  await validate(page).click();
  await dialog(page).getByRole("button", { name: "Save and validate" }).click();
  await expect(summary(page).locator(".deck-validation-state--valid")).toHaveText("Legal");
  const saved = await savedVersion(page, deckId);
  expect(saved.revision).toBe(before.revision + 1);
  expect(writes).toEqual(["save", `validate ${saved.versionId}`]);

  // A successful save followed by a failed check belongs to the new revision, not the old one.
  await addIsland(page);
  writes.length = 0;
  await page.route(`**/api/decks/${deckId}/validation?*`, (route) => route.fulfill({ status: 500, json: {} }));
  await validate(page).click();
  await dialog(page).getByRole("button", { name: "Save and validate" }).click();
  await expect(summary(page).locator(".deck-validation-state--unknown")).toHaveText("Unknown");
  const unchecked = await savedVersion(page, deckId);
  expect(unchecked.revision).toBe(saved.revision + 1);
  expect(writes).toEqual(["save", `validate ${unchecked.versionId}`]);
});

test("a stale save (another writer got there first) checks nothing and keeps the draft", async ({ page }) => {
  const deckId = await seedDeck(page, 99);
  await openBuild(page, deckId);
  const headers = await headersFor(page);
  await addIsland(page);
  // Another writer advances the deck behind the draft.
  const current = await (await page.request.get(`/api/decks/${deckId}`)).json();
  const other = await page.request.post(`/api/decks/${deckId}/versions`, {
    headers,
    data: {
      expectedActiveVersionId: current.document.version.versionId,
      expectedCatalogReview: current.catalogReview,
      document: {
        ...current.document,
        version: { ...current.document.version, title: `${current.document.version.title} other writer` },
      },
    },
  });
  expect(other.ok(), await other.text()).toBe(true);
  const advanced = await savedVersion(page, deckId);
  const writes = traceWrites(page, deckId);

  await validate(page).click();
  await dialog(page).getByRole("button", { name: "Save and validate" }).click();
  await expect(page.locator(".deck-save-failure")).toBeVisible();
  expect(writes).toEqual(["save"]);
  expect((await savedVersion(page, deckId)).versionId).toBe(advanced.versionId);
  expect(await draftIslands(page)).toBe(99);

  // The stale draft is never offered for a second write: no Retry, and Validate only rechecks the head.
  await expect(page.locator(".deck-save-failure").getByRole("button", { name: "Retry" })).toHaveCount(0);
  await validate(page).click();
  if (await dialog(page).isVisible()) await dialog(page).getByRole("button", { name: "Save and validate" }).click();
  await page.waitForTimeout(600);
  expect(writes).toEqual(["save"]);
  expect((await savedVersion(page, deckId)).versionId).toBe(advanced.versionId);
});

test("Validate while a Save is in flight waits for that revision; an edit made meanwhile cancels the check", async ({
  page,
}) => {
  const deckId = await seedDeck(page, 99);
  const before = await savedVersion(page, deckId);
  await openBuild(page, deckId);
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let hold = true;
  await page.route(`**/api/decks/${deckId}/versions`, async (route) => {
    if (hold && route.request().method() === "POST") await held;
    await route.continue();
  });
  const writes = traceWrites(page, deckId);

  await addIsland(page);
  await clickBuildSave(page);
  await expect(page.locator('[data-save-state="saving"]')).toBeVisible();
  // Saving is the user's own decision already: no second prompt, and no second write.
  await validate(page).click();
  await expect(dialog(page)).toBeHidden();
  await page.waitForTimeout(300);
  expect(writes).toEqual(["save"]);
  release();
  await expect(summary(page).locator(".deck-validation-state--valid")).toHaveText("Legal");
  const saved = await savedVersion(page, deckId);
  expect(saved.revision).toBe(before.revision + 1);
  expect(writes).toEqual(["save", `validate ${saved.versionId}`]);

  // Second pass: a further edit lands during the save, so the acknowledged revision is already superseded.
  hold = false;
  writes.length = 0;
  let release2!: () => void;
  const held2 = new Promise<void>((resolve) => {
    release2 = resolve;
  });
  await page.unroute(`**/api/decks/${deckId}/versions`);
  await page.route(`**/api/decks/${deckId}/versions`, async (route) => {
    if (route.request().method() === "POST") await held2;
    await route.continue();
  });
  await addIsland(page);
  await clickBuildSave(page);
  await expect(page.locator('[data-save-state="saving"]')).toBeVisible();
  await validate(page).click();
  await addIsland(page, { unsaved: false });
  release2();
  await expect(page.locator('[data-save-state="unsaved"]')).toBeVisible();
  await page.waitForTimeout(500);
  expect(writes).toEqual(["save"]);
  const second = await savedVersion(page, deckId);
  expect(second.revision).toBe(saved.revision + 1);
  expect(islands(second)).toBe(100);
  expect(await draftIslands(page)).toBe(101);
});

test("the plain editor still autosaves; Validate there never asks", async ({ page }) => {
  const deckId = await seedDeck(page, 99);
  const before = await savedVersion(page, deckId);
  await page.goto(`/#decks/${deckId}`);
  await expect(page.getByRole("button", { name: "Increase Island quantity" })).toBeVisible();
  await expect(toggle(page)).toHaveAttribute("aria-pressed", "false");
  const writes = traceWrites(page, deckId);
  await page.getByRole("button", { name: "Increase Island quantity" }).click();
  await validate(page).click();
  await expect(dialog(page)).toBeHidden();
  await expect(summary(page).locator(".deck-validation-state--valid")).toHaveText("Legal");
  const saved = await savedVersion(page, deckId);
  expect(saved.revision).toBe(before.revision + 1);
  expect(writes).toEqual(["save", `validate ${saved.versionId}`]);
});
