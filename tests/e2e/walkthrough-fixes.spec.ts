import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import {
  type DeckDocument,
  type DeckEntry,
  deckEntryIdSchema,
  oracleIdSchema,
  printingIdSchema,
} from "../../packages/shared/src/index.js";
import { revealCollectionImport } from "./collection-import-helpers.js";
import { activateQuantity, openDeckAction, openEditableList } from "./deck-actions-helpers.js";

const name = "Fixture Dawn // Fixture Dusk";
const oracleId = oracleIdSchema.parse("10000000-0000-4000-8000-000000000001");
const printingA = printingIdSchema.parse("20000000-0000-4000-8000-000000000001");
const printingB = printingIdSchema.parse("20000000-0000-4000-8000-000000000002");

async function waitSaved(page: Page) {
  // With openEditableList's Save timer running it saves by itself; without it, Ctrl+S saves the Build draft.
  const timer = await page.evaluate(() => Boolean((window as unknown as { __e2eAutoSave?: number }).__e2eAutoSave));
  if (!timer && (await page.locator('[data-save-state="unsaved"]').count())) await page.keyboard.press("Control+S");
  await expect(page.locator("[data-save-state]")).toHaveAttribute("data-save-state", "idle");
}

/**
 * Lets a test hold animation frames so it can observe the state before a
 * deferred focus frame runs.
 */
async function holdAnimationFrames(page: Page) {
  await page.addInitScript(() => {
    const nativeRaf = window.requestAnimationFrame.bind(window);
    const nativeCancel = window.cancelAnimationFrame.bind(window);
    const held = new Map<number, FrameRequestCallback>();
    let nextId = 1;
    const state = window as Window & {
      __holdRaf?: boolean;
      __releaseRaf?: () => void;
    };
    state.__holdRaf = false;
    window.requestAnimationFrame = (callback: FrameRequestCallback) => {
      if (!state.__holdRaf) return nativeRaf(callback);
      const id = nextId++;
      held.set(id, callback);
      return id;
    };
    window.cancelAnimationFrame = (id: number) => {
      if (held.delete(id)) return;
      nativeCancel(id);
    };
    state.__releaseRaf = () => {
      const callbacks = [...held.values()];
      held.clear();
      for (const callback of callbacks) nativeRaf(callback);
    };
  });
}

async function seedDeck(page: Page, title: string) {
  const health = await (await page.request.get("/api/health")).json();
  const headers = { Origin: "http://127.0.0.1:4311", "x-mtg-tool-write-token": health.writeToken };
  const created = await page.request.post("/api/decks", { headers, data: { title } });
  expect(created.ok()).toBe(true);
  const { document } = (await created.json()) as { document: DeckDocument };
  const entry = (quantity: number, board: DeckEntry["board"], printing: DeckEntry["printing"]): DeckEntry => ({
    entryId: deckEntryIdSchema.parse(randomUUID()),
    quantity,
    board,
    name,
    identity: { state: "known", oracleId },
    printing,
  });
  const exact = (printingId: typeof printingA, value: "nonfoil" | "foil"): DeckEntry["printing"] => ({
    state: "printing",
    printingId,
    finish: { state: "exact", value },
  });
  document.version.entries = [
    entry(1, "mainboard", exact(printingA, "nonfoil")),
    entry(2, "sideboard", exact(printingA, "nonfoil")),
    entry(5, "maybeboard", exact(printingB, "nonfoil")),
    entry(2, "mainboard", exact(printingA, "foil")),
    entry(4, "considering", { state: "printing", printingId: printingA, finish: { state: "any" } }),
    entry(6, "companion", { state: "unlocked" }),
  ];
  const saved = await page.request.post(`/api/decks/${document.deckId}/versions`, {
    headers,
    data: { document, expectedActiveVersionId: document.version.versionId },
  });
  expect(saved.ok(), await saved.text()).toBe(true);
  return { document: (await saved.json()).document as DeckDocument, headers };
}

const deckRow = (page: Page, entryId: string) => page.locator(`[data-entry-id="${entryId}"]`).first();

async function openPrintingDialog(page: Page, entryId: string) {
  const row = deckRow(page, entryId);
  // Centre the row before the pointer menu opens: scrolling a partly visible row
  // would dismiss the menu, which intentionally closes on scroll.
  await row.evaluate((element) => element.scrollIntoView({ block: "center", behavior: "instant" }));
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
  await row.click({ button: "right" });
  await page
    .getByRole("menu", { name: `${name} actions` })
    .getByRole("menuitem", { name: "Change printing…" })
    .click();
  return page.getByRole("dialog", { name: "Change printing" });
}

async function openSheet(page: Page, entryId: string) {
  const sheet = await openPrintingDialog(page, entryId);
  await expect(sheet.locator(".deck-printing-sheet-card")).toHaveCount(2);
  return sheet;
}

async function seedExportDeck(page: Page, title: string) {
  const seeded = await seedDeck(page, title);
  seeded.document.version.entries = seeded.document.version.entries
    .filter((entry) => entry.board === "mainboard" || entry.board === "sideboard")
    .map((entry) => ({
      ...entry,
      board: entry.quantity === 1 ? ("commander" as const) : entry.board,
      printing: {
        state: "printing" as const,
        printingId: printingB,
        finish: { state: "exact" as const, value: "nonfoil" as const },
      },
    }));
  const saved = await page.request.post(`/api/decks/${seeded.document.deckId}/versions`, {
    headers: seeded.headers,
    data: { document: seeded.document, expectedActiveVersionId: seeded.document.version.versionId },
  });
  expect(saved.ok(), await saved.text()).toBe(true);
  return (await saved.json()).document as DeckDocument;
}

test("Destination export flushes buffered quantities and exports the active saved version while history is selected", async ({
  page,
}, info) => {
  const document = await seedExportDeck(page, `Destination buffered ${info.project.name}`);
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let started!: () => void;
  const pending = new Promise<void>((resolve) => {
    started = resolve;
  });
  await page.route(`**/api/decks/${document.deckId}/versions`, async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    started();
    await held;
    return route.continue();
  });
  await page.goto(`/#decks/${document.deckId}`);
  await openEditableList(page);
  const row = page.locator('section[aria-label="Mainboard"] .deck-entry-row').first();
  await activateQuantity(row.getByRole("button", { name: `Increase ${name} quantity` }));
  await pending;
  let exportReads = 0;
  page.on("request", (request) => {
    if (request.url().includes("/export/manabox.txt")) exportReads++;
  });
  await (await openDeckAction(page, "Export")).click();
  const dialog = page.getByRole("dialog", { name: "Export" });
  await expect(dialog).toHaveCount(0);
  expect(exportReads).toBe(0);
  release();
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("textbox", { name: "Decklist" })).toHaveValue(
    new RegExp(`3 ${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`),
  );
  const after = (await (await page.request.get(`/api/decks/${document.deckId}`)).json()).document;
  expect(after.version.versionId).not.toBe(document.version.versionId);
  await page.keyboard.press("Escape");
  await waitSaved(page);
  await page.locator(".deck-history-disclosure summary").click();
  await page.getByLabel("Choose a saved deck state").selectOption(document.version.versionId);
  await expect(page.getByRole("button", { name: "Restore this version" })).toBeVisible();
  await (await openDeckAction(page, "Export")).click();
  await expect(dialog.getByRole("textbox", { name: "Decklist" })).toHaveValue(
    new RegExp(`3 ${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`),
  );
  expect((await (await page.request.get(`/api/decks/${document.deckId}`)).json()).document).toEqual(after);
});

test("Export TXT previews printings and names only, downloads displayed bytes, and preserves the deck @mobile", async ({
  page,
}, testInfo) => {
  const document = await seedExportDeck(page, `Export TXT ${testInfo.project.name}`);
  let exportReads = 0;
  page.on("request", (request) => {
    if (request.url().includes("/export/manabox.txt")) exportReads++;
  });
  await page.goto(`/#decks/${document.deckId}`);
  const trigger = page.getByRole("button", { name: "Deck actions", exact: true });
  const dialog = page.getByRole("dialog", { name: "Export" });
  await (await openDeckAction(page, "Export")).click();
  // showModal() runs in an effect; wait for the open dialog before sending keys.
  await expect(dialog).toBeVisible();
  const checkbox = dialog.getByRole("switch", { name: "Include printings" });
  const preview = dialog.getByRole("textbox", { name: "Decklist" });
  await expect(checkbox).toBeChecked();
  await checkbox.focus();
  await page.keyboard.press("Shift+Tab");
  await expect(dialog.getByRole("button", { name: "Close", exact: true })).toBeFocused();
  await expect(preview).toHaveValue(
    `// COMMANDER\n1 ${name} (TST) 002a\n\n2 ${name} (TST) 002a\n\n// SIDEBOARD\n2 ${name} (TST) 002a\n`,
  );
  await checkbox.focus();
  await page.keyboard.press("Space");
  await expect(checkbox).not.toBeChecked();
  const expected = `// COMMANDER\n1 ${name}\n\n2 ${name}\n\n// SIDEBOARD\n2 ${name}\n`;
  await expect(preview).toHaveValue(expected);
  await page.screenshot({ path: `.local/batch5-txt-${testInfo.project.name}.png` });
  expect((await new AxeBuilder({ page }).include(".deck-text-export-dialog").analyze()).violations).toEqual([]);
  expect(await page.evaluate(() => globalThis.document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  const readsBefore = exportReads;
  const downloadEvent = page.waitForEvent("download");
  await dialog.getByRole("button", { name: "Download .txt" }).click();
  const download = await downloadEvent;
  expect(await readFile((await download.path())!, "utf8")).toBe(expected);
  expect(exportReads).toBe(readsBefore);
  // CSV with printings off: three columns, one row per entry, downloaded exactly as served.
  const csvOff = page.waitForEvent("download");
  await dialog.getByRole("button", { name: "Download .csv" }).click();
  const csvOffText = await readFile((await (await csvOff).path())!, "utf8");
  expect(csvOffText.split(/\r?\n/)[0]).toBe("quantity,name,board");
  expect(csvOffText).toContain(name);
  // The printings switch turns back ON (it used to stay stuck off) and CSV gains the printing columns.
  await checkbox.focus();
  await page.keyboard.press("Space");
  await expect(checkbox).toBeChecked();
  await expect(preview).toHaveValue(/\(TST\) 002a/);
  const csvOn = page.waitForEvent("download");
  await dialog.getByRole("button", { name: "Download .csv" }).click();
  const csvOnText = await readFile((await (await csvOn).path())!, "utf8");
  expect(csvOnText.split(/\r?\n/)[0]).toBe("quantity,name,board,set_code,collector_number,scryfall_id,finish");
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(trigger).toBeFocused();
  await (await openDeckAction(page, "Export")).click();
  // showModal() runs in an effect; wait for the open dialog before sending keys.
  await expect(dialog).toBeVisible();
  await expect(checkbox).toBeChecked();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(trigger).toBeFocused();
  const after = (await (await page.request.get(`/api/decks/${document.deckId}`)).json()).document;
  expect({ ...after, checks: undefined }).toEqual({ ...document, checks: undefined });
});

test("Export offers names only when printing export fails", async ({ page }, testInfo) => {
  const document = await seedExportDeck(page, `Export fallback ${testInfo.project.name}`);
  await page.route("**/export/manabox.txt**", async (route) => {
    if (route.request().url().includes("includePrintings=true")) {
      await route.fulfill({
        status: 400,
        contentType: "application/json",
        body: JSON.stringify({ error: "Cannot determine a finish for: Fixture" }),
      });
    } else await route.continue();
  });
  await page.goto(`/#decks/${document.deckId}`);
  await (await openDeckAction(page, "Export")).click();
  const dialog = page.getByRole("dialog", { name: "Export" });
  await dialog.getByRole("button", { name: "Export without printings" }).click();
  await expect(dialog.getByRole("switch", { name: "Include printings" })).not.toBeChecked();
  await expect(dialog.getByRole("textbox", { name: "Decklist" })).toHaveValue(new RegExp(name));
  await expect(dialog.getByRole("button", { name: "Download .txt" })).toBeEnabled();
});

test("Export Copy puts the shown list on the clipboard and reports a blocked write", async ({
  page,
  context,
}, testInfo) => {
  const document = await seedExportDeck(page, `Export copy ${testInfo.project.name}`);
  await page.goto(`/#decks/${document.deckId}`);
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: new URL(page.url()).origin });
  await (await openDeckAction(page, "Export")).click();
  const dialog = page.getByRole("dialog", { name: "Export" });
  const checkbox = dialog.getByRole("switch", { name: "Include printings" });
  const preview = dialog.getByRole("textbox", { name: "Decklist" });
  const copy = dialog.getByRole("button", { name: /^(?:Copy|Copied)$/ });
  // Windows normalizes clipboard line endings to CRLF; the shown textarea uses LF.
  const clipboardText = async () => (await page.evaluate(() => navigator.clipboard.readText())).replace(/\r\n/g, "\n");
  await expect(checkbox).toBeChecked();
  await expect(preview).toHaveValue(/\(TST\) 002a/);
  const withPrintings = await preview.inputValue();
  await copy.click();
  await expect(dialog.getByRole("button", { name: "Copied", exact: true })).toBeVisible();
  expect(await clipboardText()).toBe(withPrintings);
  expect(withPrintings).toContain("(TST) 002a");
  await checkbox.uncheck();
  const namesOnly = `// COMMANDER\n1 ${name}\n\n2 ${name}\n\n// SIDEBOARD\n2 ${name}\n`;
  await expect(preview).toHaveValue(namesOnly);
  // Let the first click's 2 s "Copied" clear, so "Copied" below proves the second write finished.
  await expect(dialog.getByRole("button", { name: "Copy", exact: true })).toBeVisible();
  await copy.click();
  await expect(dialog.getByRole("button", { name: "Copied", exact: true })).toBeVisible();
  expect(await clipboardText()).toBe(namesOnly);
  await expect(dialog.getByRole("button", { name: "Copy", exact: true })).toBeVisible();
  // A rejected write leaves the resting label and shows the fallback message.
  await page.evaluate(() => {
    Object.defineProperty(navigator.clipboard, "writeText", {
      configurable: true,
      value: () => Promise.reject(new Error("clipboard blocked by fixture")),
    });
  });
  await copy.click();
  await expect(dialog.getByRole("alert")).toHaveText("Copy was blocked by the browser; use Download .txt instead.");
  // Read once, not retried: a wrong "Copied" would self-clear within 2 s and slip past a retrying assertion.
  expect(await copy.textContent()).toBe("Copy");
});

test("Export closes when the area outside the dialog is clicked and returns focus to the button", async ({
  page,
}, testInfo) => {
  const document = await seedExportDeck(page, `Export outside ${testInfo.project.name}`);
  await page.goto(`/#decks/${document.deckId}`);
  const trigger = page.getByRole("button", { name: "Deck actions", exact: true });
  await (await openDeckAction(page, "Export")).click();
  const dialog = page.getByRole("dialog", { name: "Export" });
  await expect(dialog).toBeVisible();
  // A click inside never closes it.
  await dialog.getByRole("textbox", { name: "Decklist" }).click();
  await expect(dialog).toBeVisible();
  // There is no destination control or explanatory prose left in the dialog.
  await expect(dialog.getByText("Destination")).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Download .txt" })).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Download .csv" })).toBeVisible();
  // A click on the dimmed area outside closes it.
  await page.mouse.click(4, 4);
  await expect(dialog).toBeHidden();
  await expect(trigger).toBeFocused();
});

test("Export without printings is not offered for an unsupported board", async ({ page }, testInfo) => {
  const seeded = await seedDeck(page, `Export board fallback ${testInfo.project.name}`);
  seeded.document.version.entries = seeded.document.version.entries.filter(
    (entry) => entry.board !== "considering" && entry.board !== "companion",
  );
  const saved = await page.request.post(`/api/decks/${seeded.document.deckId}/versions`, {
    headers: seeded.headers,
    data: { document: seeded.document, expectedActiveVersionId: seeded.document.version.versionId },
  });
  expect(saved.ok(), await saved.text()).toBe(true);
  const document = (await saved.json()).document as DeckDocument;
  await page.goto(`/#decks/${document.deckId}`);
  await (await openDeckAction(page, "Export")).click();
  const dialog = page.getByRole("dialog", { name: "Export" });
  await expect(dialog.getByRole("alert")).toContainText("cannot preserve the maybeboard board");
  await expect(dialog.getByRole("button", { name: "Export without printings" })).toHaveCount(0);
});

test("Export TXT disables downloading after failure and retries within the preview", async ({ page }, testInfo) => {
  const document = await seedExportDeck(page, `Export retry ${testInfo.project.name}`);
  let failNext = true;
  await page.route(`**/api/decks/${document.deckId}/export/manabox.txt*`, async (route) => {
    if (failNext) {
      failNext = false;
      return route.fulfill({ status: 503, json: { error: "TXT export fixture unavailable" } });
    }
    return route.continue();
  });
  await page.goto(`/#decks/${document.deckId}`);
  await (await openDeckAction(page, "Export")).click();
  const dialog = page.getByRole("dialog", { name: "Export" });
  await expect(dialog.getByRole("alert")).toContainText("TXT export fixture unavailable");
  const download = dialog.getByRole("button", { name: "Download .txt" });
  await expect(download).toBeDisabled();
  await dialog.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(download).toBeEnabled();
  await expect(dialog.getByRole("textbox", { name: "Decklist" })).toHaveValue(/\(TST\) 002a/);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
});

test("Export TXT cancels superseded toggle requests and keeps the latest preview", async ({ page }, testInfo) => {
  const document = await seedExportDeck(page, `Export toggle ${testInfo.project.name}`);
  let release: () => void = () => {};
  let notifyStarted: () => void = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const started = new Promise<void>((resolve) => {
    notifyStarted = resolve;
  });
  await page.route(`**/api/decks/${document.deckId}/export/manabox.txt*`, async (route) => {
    if (new URL(route.request().url()).searchParams.get("includePrintings") !== "false") return route.continue();
    notifyStarted();
    await held;
    await route.fulfill({ contentType: "text/plain", body: "superseded names-only response" }).catch(() => {});
  });
  await page.goto(`/#decks/${document.deckId}`);
  await (await openDeckAction(page, "Export")).click();
  const dialog = page.getByRole("dialog", { name: "Export" });
  const checkbox = dialog.getByRole("switch", { name: "Include printings" });
  const preview = dialog.getByRole("textbox", { name: "Decklist" });
  await expect(preview).toHaveValue(/\(TST\) 002a/);
  const previousText = await preview.inputValue();
  const previousElement = await preview.elementHandle();
  const previousBounds = await preview.boundingBox();
  const previousDialogBounds = await dialog.boundingBox();
  await checkbox.uncheck();
  await started;
  await expect(preview).toBeVisible();
  await expect(preview).toHaveValue(previousText);
  expect(await preview.evaluate((element, previous) => element === previous, previousElement)).toBe(true);
  expect(await preview.boundingBox()).toEqual(previousBounds);
  expect(await dialog.boundingBox()).toEqual(previousDialogBounds);
  await expect(dialog.locator(".deck-text-export-preview")).toHaveAttribute("aria-busy", "true");
  await expect(dialog.getByRole("button", { name: "Download .txt" })).toBeDisabled();
  const aborted = page.waitForEvent("requestfailed", {
    predicate: (request) => request.url().includes("includePrintings=false"),
  });
  await checkbox.check();
  await aborted;
  release();
  await expect(preview).toHaveValue(/\(TST\) 002a/);
  await expect(dialog.getByRole("button", { name: "Download .txt" })).toBeEnabled();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
});

test("Deck title pencil edits only the inline name and keeps subsequent construction on the new head @mobile", async ({
  page,
}, testInfo) => {
  const title = `Title pencil ${testInfo.project.name}`;
  const { document } = await seedDeck(page, title);
  const artworkBefore = (await (await page.request.get("/api/decks")).json()).decks.find(
    (deck: { deckId: string }) => deck.deckId === document.deckId,
  ).artwork;
  await page.route("**/api/images/**", (route) =>
    route.fulfill({
      contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="420"><rect width="300" height="420" fill="#244236"/></svg>',
    }),
  );
  await page.goto(`/#decks/${document.deckId}`);
  await openEditableList(page);
  const pencil = page.getByRole("button", { name: "Edit deck name", exact: true });
  const input = page.getByRole("textbox", { name: "Deck name", exact: true });
  await expect(pencil).toBeEnabled();
  await pencil.focus();
  await page.keyboard.press("Enter");
  await expect(input).toBeFocused();
  await expect(input).toHaveValue(title);
  expect(await input.evaluate((element: HTMLInputElement) => [element.selectionStart, element.selectionEnd])).toEqual([
    0,
    title.length,
  ]);
  await expect(page.getByRole("dialog", { name: "Edit deck" })).toBeHidden();
  await page.screenshot({ path: `.local/deck-title-editing-${testInfo.project.name}.png` });
  expect(await page.evaluate(() => globalThis.document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await input.fill("Cancelled title");
  await input.press("Escape");
  await expect(input).toBeHidden();
  await expect(pencil).toBeFocused();
  await expect(page.getByRole("heading", { level: 1, name: title, exact: true })).toBeVisible();
  await pencil.click();
  await input.fill(" ");
  await input.press("Enter");
  await expect(page.locator("#deck-title-error")).toHaveText("Enter a deck name from 1 to 500 characters.");
  // The field itself stops at the limit, so a longer name cannot be entered.
  await input.fill("x".repeat(501));
  await expect(input).toHaveValue("x".repeat(500));
  const renamedTitle = "Renamed in deck";
  await page.route(`**/api/decks/${document.deckId}/versions`, (route) =>
    route.request().method() === "POST"
      ? route.fulfill({ status: 503, json: { error: "Title save fixture failure" } })
      : route.continue(),
  );
  await input.fill(renamedTitle);
  await input.press("Enter");
  await expect(page.locator("#deck-title-error")).toHaveText("Title save fixture failure");
  await expect(input).toHaveValue(renamedTitle);
  await expect(input).toBeEnabled();
  await page.unroute(`**/api/decks/${document.deckId}/versions`);
  await page.getByRole("button", { name: "Save deck name", exact: true }).click();
  await expect(input).toBeHidden();
  await expect(pencil).toBeFocused();
  await expect(page.getByRole("heading", { level: 1, name: renamedTitle, exact: true })).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`#decks/${document.deckId}$`));
  const renamed = (await (await page.request.get(`/api/decks/${document.deckId}`)).json()).document as DeckDocument;
  expect(renamed.version.entries).toEqual(document.version.entries);
  expect(renamed.version.previousVersionId).toBe(document.version.versionId);
  const artworkAfter = (await (await page.request.get("/api/decks")).json()).decks.find(
    (deck: { deckId: string }) => deck.deckId === document.deckId,
  ).artwork;
  expect(artworkAfter).toEqual(artworkBefore);
  await page.getByText("Version history", { exact: true }).click();
  await expect(page.getByLabel("Choose a saved deck state")).toHaveValue(renamed.version.versionId);
  await expect(page.getByLabel("Choose a saved deck state").locator("option")).toHaveCount(3);
  await page.getByRole("heading", { level: 1 }).scrollIntoViewIfNeeded();
  await page.screenshot({ path: `.local/deck-title-pencil-${testInfo.project.name}.png` });
  const entry = document.version.entries.find((item) => item.board === "mainboard" && item.quantity === 1)!;
  const submitted: { document: DeckDocument; expectedActiveVersionId: string }[] = [];
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(`**/api/decks/${document.deckId}/versions`, async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    submitted.push(route.request().postDataJSON());
    await pending;
    await route.continue();
  });
  await activateQuantity(
    page.locator(`[data-entry-id="${entry.entryId}"]`).getByRole("button", { name: `Increase ${name} quantity` }),
  );
  try {
    await expect(pencil).toBeDisabled();
    await expect(page.locator("[data-save-state]")).toHaveAttribute("data-save-state", "saving");
  } finally {
    release();
  }
  await waitSaved(page);
  expect(submitted).toHaveLength(1);
  expect(submitted[0]?.expectedActiveVersionId).toBe(renamed.version.versionId);
  expect(submitted[0]?.document.version.title).toBe(renamedTitle);
  await expect(pencil).toBeEnabled();
  const saved = (await (await page.request.get(`/api/decks/${document.deckId}`)).json()).document as DeckDocument;
  expect(saved.version.title).toBe(renamedTitle);
  expect(saved.version.entries.find((item) => item.entryId === entry.entryId)?.quantity).toBe(2);
  const original = (
    await (await page.request.get(`/api/decks/${document.deckId}/versions/${document.version.versionId}`)).json()
  ).document;
  expect(original).toEqual(document);
  await pencil.click();
  await expect(input).toHaveValue(renamedTitle);
  await input.press("Escape");
});

test("Presentation Save reports progress, retains failed edits and persists one guarded rename with exact artwork", async ({
  page,
}, testInfo) => {
  const title = `Presentation save ${testInfo.project.name} ${Date.now()}`;
  const { document } = await seedDeck(page, title);
  await page.route("**/api/images/**", (route) =>
    route.fulfill({
      contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="420"><rect width="300" height="420" fill="#244236"/></svg>',
    }),
  );
  await page.goto("/#decks");
  await page.getByRole("button", { name: `${title} options` }).click();
  await page.getByRole("menuitem", { name: "Edit", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Edit deck" });
  const input = dialog.getByRole("textbox", { name: "Name", exact: true });
  const save = dialog.getByRole("button", { name: "Save", exact: true });
  await expect(save).toBeEnabled();
  const artwork = await dialog.locator(".deck-image-preview img").getAttribute("src");
  await input.fill(`${title} renamed`);
  let releaseSave!: () => void;
  let requests = 0;
  await page.route(`**/api/decks/${document.deckId}/presentation`, async (route) => {
    requests++;
    if (requests === 1) {
      await new Promise<void>((resolve) => {
        releaseSave = resolve;
      });
      await route.fulfill({ status: 503, json: { error: "Presentation save fixture failure" } });
    } else await route.continue();
  });
  await save.click();
  await expect(dialog.getByRole("button", { name: "Saving…", exact: true })).toBeDisabled();
  await expect(input).toBeDisabled();
  await expect(dialog.getByRole("button", { name: "Cancel", exact: true })).toBeDisabled();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeVisible();
  expect(requests).toBe(1);
  await page.screenshot({ path: `.local/deck-presentation-saving-${testInfo.project.name}.png` });
  releaseSave();
  await expect(dialog.getByRole("alert")).toHaveText("Presentation save fixture failure");
  await expect(input).toHaveValue(`${title} renamed`);
  // A save failure is an operation error, not a name-validation error.
  await expect(input).not.toHaveAttribute("aria-invalid");
  await expect(input).not.toHaveAttribute("aria-describedby");
  await expect(save).toBeEnabled();
  await save.click();
  await expect(dialog).toBeHidden();
  expect(requests).toBe(2);
  await page.getByRole("button", { name: `${title} renamed options` }).click();
  await page.getByRole("menuitem", { name: "Edit", exact: true }).click();
  await expect(input).toHaveValue(`${title} renamed`);
  await expect(save).toBeEnabled();
  await expect(dialog.locator(".deck-image-preview img")).toHaveAttribute("src", artwork!);
  const persisted = (await (await page.request.get(`/api/decks/${document.deckId}`)).json()).document as DeckDocument;
  expect(persisted.version.revision).toBe(document.version.revision + 1);
  expect(persisted.version.previousVersionId).toBe(document.version.versionId);
  expect(persisted.version.entries).toEqual(document.version.entries);
  const original = (
    await (await page.request.get(`/api/decks/${document.deckId}/versions/${document.version.versionId}`)).json()
  ).document;
  expect(original).toEqual(document);
});

test("Deck save buffer keeps rapid clicks responsive through a delayed write and saves two guarded batches @mobile", async ({
  page,
}, testInfo) => {
  const { document } = await seedDeck(page, `Buffered lands ${testInfo.project.name} ${Date.now()}`);
  const entry = document.version.entries.find((item) => item.board === "mainboard" && item.quantity === 1)!;
  const submitted: { expectedActiveVersionId: string; document: DeckDocument }[] = [];
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(`**/api/decks/${document.deckId}/versions`, async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    submitted.push(route.request().postDataJSON());
    if (submitted.length === 1) await pending;
    return route.continue();
  });
  await page.goto(`/#decks/${document.deckId}`);
  await openEditableList(page);
  const row = page
    .locator('section[aria-label="Mainboard"] .deck-entry-row')
    .filter({ has: page.locator(".deck-entry-live-quantity", { hasText: /^1$/ }) });
  const add = row.getByRole("button", { name: `Increase ${name} quantity` });
  // Dispatch one burst within a single render to catch stale closure/lost-click bugs.
  const started = Date.now();
  await add.evaluate((button) => {
    for (let i = 0; i < 10; i++) (button as HTMLButtonElement).click();
  });
  const selected = page
    .locator('section[aria-label="Mainboard"] .deck-entry-row')
    .filter({ has: page.locator(".deck-entry-live-quantity", { hasText: /^11$/ }) });
  await expect(selected).toHaveCount(1);
  const immediateElapsedMs = Date.now() - started;
  try {
    await expect(page.locator("[data-save-state]")).toHaveAttribute("data-save-state", "saving");
    const increase = selected.getByRole("button", { name: `Increase ${name} quantity` });
    await expect(increase).toBeEnabled();
    await increase.evaluate((button) => {
      for (let i = 0; i < 10; i++) (button as HTMLButtonElement).click();
    });
    await expect(
      page.locator('section[aria-label="Mainboard"] .deck-entry-live-quantity').filter({ hasText: /^21$/ }),
    ).toHaveCount(1);
    expect(submitted).toHaveLength(1);
    await expect(await openDeckAction(page, "Delete")).toHaveAttribute("aria-disabled", "true");
    await page.keyboard.press("Escape");
    await expect(page.locator(".deck-save-state")).toContainText("Saving");
  } finally {
    release();
  }
  await waitSaved(page);
  expect(submitted).toHaveLength(2);
  expect(submitted[0]?.expectedActiveVersionId).toBe(document.version.versionId);
  const saved = (await (await page.request.get(`/api/decks/${document.deckId}`)).json()).document as DeckDocument;
  expect(submitted[1]?.expectedActiveVersionId).toBe(saved.version.previousVersionId);
  expect(saved.version.revision).toBe(document.version.revision + 2);
  expect(saved.version.entries.find((item) => item.entryId === entry.entryId)?.quantity).toBe(21);
  expect(saved.version.entries.filter((item) => item.entryId !== entry.entryId)).toEqual(
    document.version.entries.filter((item) => item.entryId !== entry.entryId),
  );
  await testInfo.attach("buffered-clicks", {
    body: JSON.stringify({ clicks: 20, commits: submitted.length, immediateElapsedMs }),
    contentType: "application/json",
  });
  await expect(page.getByRole("button", { name: "Undo deck change" })).toBeEnabled();
  await page.getByRole("button", { name: "Undo deck change" }).click();
  // The chip named the last click, so Undo reverses that click, not the whole debounced batch.
  await expect(
    page.locator('section[aria-label="Mainboard"] .deck-entry-live-quantity').filter({ hasText: /^20$/ }),
  ).toHaveCount(1);
  // The change is confirmed in the undo window's live text, with no Dismiss banner.
  const undoWindow = page.getByRole("group", { name: "Undo or redo the latest deck change" });
  await expect(undoWindow).toContainText(/^Undid /);
  await expect(page.locator(".deck-message")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Redo deck change" })).toBeEnabled();
  await page.getByRole("button", { name: "Redo deck change" }).click();
  await expect(undoWindow).toContainText("Restored saved deck change.");
  await expect(page.locator(".deck-message")).toHaveCount(0);
  await expect(
    page.locator('section[aria-label="Mainboard"] .deck-entry-live-quantity').filter({ hasText: /^21$/ }),
  ).toHaveCount(1);
  // Undo/redo is a 10 s window: a reload starts clean and Version History keeps every acknowledged revision.
  // An undo immediately redone before its debounce can collapse to the same state, so the count is a floor.
  await expect(page.locator(".deck-save-state")).toHaveText("All changes saved");
  await page.clock.install();
  await page.reload();
  await openEditableList(page);
  const quantity = (n: number) =>
    page.locator('section[aria-label="Mainboard"] .deck-entry-live-quantity').filter({ hasText: new RegExp(`^${n}$`) });
  const undo = page.getByRole("button", { name: "Undo deck change" });
  await expect(quantity(21)).toHaveCount(1);
  await expect(undo).toHaveCount(0);
  await page.locator("body").press("Control+z");
  await expect(quantity(21)).toHaveCount(1);
  expect(
    ((await (await page.request.get(`/api/decks/${document.deckId}/versions`)).json()) as { versions: unknown[] })
      .versions.length,
  ).toBeGreaterThanOrEqual(4);
  // A confirmed save restarts the 10 s window, so it must land before the clock moves.
  const decreaseSaved = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" && response.url().endsWith(`/api/decks/${document.deckId}/versions`),
  );
  await activateQuantity(
    page
      .locator('section[aria-label="Mainboard"] .deck-entry-row')
      .filter({ has: page.locator(".deck-entry-live-quantity", { hasText: /^21$/ }) })
      .getByRole("button", { name: `Decrease ${name} quantity` }),
  );
  await expect(quantity(20)).toHaveCount(1);
  await expect(undo).toBeEnabled();
  await decreaseSaved;
  await waitSaved(page);
  if (testInfo.project.name.includes("mobile")) {
    // Touch pointers ignore sticky hover (#247), so only the 10 s window closes it.
    await page.clock.fastForward(11_000);
  } else {
    // Hovering does not pause the window: it closes 10 s after the last change (#1306).
    await undo.hover();
    await page.clock.fastForward(9_000);
    await expect(undo).toBeVisible();
    await page.clock.fastForward(2_000);
  }
  await expect(undo).toHaveCount(0);
  // Shortcuts expire with the window; an edit reopens it and the shortcut works again.
  await page.locator("body").press("Control+z");
  await expect(quantity(20)).toHaveCount(1);
  await activateQuantity(
    page
      .locator('section[aria-label="Mainboard"] .deck-entry-row')
      .filter({ has: page.locator(".deck-entry-live-quantity", { hasText: /^20$/ }) })
      .getByRole("button", { name: `Increase ${name} quantity` }),
  );
  await expect(undo).toBeEnabled();
  // Shortcuts belong to text fields while typing.
  await expect(quantity(21)).toHaveCount(1);
  await page.getByPlaceholder("Add cards").press("Control+z");
  await expect(quantity(21)).toHaveCount(1);
  await page.getByPlaceholder("Add cards").blur();
  await page.locator("body").press("Control+z");
  await expect(quantity(20)).toHaveCount(1);
});
test("Walkthrough deck edits and undo wait while a retained deck reloads its current revision", async ({
  page,
}, testInfo) => {
  const { document } = await seedDeck(page, `Retained edit ${testInfo.project.name} ${Date.now()}`);
  const entry = document.version.entries.find((item) => item.board === "mainboard" && item.quantity === 1)!;
  const renamedTitle = `${document.version.title} renamed`;
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  page.on("console", (message) => {
    const url = message.location().url;
    // The e2e server has no catalog review binding, so the app-wide Commander profile recheck (#622) gets a 503.
    if (message.type() !== "error" || url.includes("/api/commander-profile/status")) return;
    // The retained view keeps its build panels open on the pre-rename revision; their
    // checks/mana/table-fit reads answer 409 until the held reload lands. Edits must never 409.
    if (/\/api\/decks\/[^/]+\/(checks|mana|table-fit)\?versionId=/.test(url) && message.text().includes("409")) return;
    consoleErrors.push(`${message.text()} @ ${url}`);
  });
  await page.route("**/api/images/**", (route) =>
    route.fulfill({
      contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="420"><rect width="300" height="420" fill="#244236"/></svg>',
    }),
  );
  // The header estimate must not race the retained version into a 409 while the reload is held.
  await page.route(`**/api/decks/${document.deckId}/bracket/refresh`, (route) =>
    route.fulfill({ json: { status: "missing-card-cache" } }),
  );
  const submitted: Array<{ expectedActiveVersionId: string }> = [];
  let releaseFirst!: () => void;
  const firstHeld = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  await page.route(`**/api/decks/${document.deckId}/versions`, async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    submitted.push(route.request().postDataJSON());
    if (submitted.length === 1) await firstHeld;
    return route.continue();
  });
  await page.goto(`/#decks/${document.deckId}`);
  await openEditableList(page);
  const row = page.locator(`[data-entry-id="${entry.entryId}"]`);
  // A rename is a document-kind undo step, the path that used to skip the buffer.
  await page.getByRole("button", { name: "Edit deck name", exact: true }).click();
  const titleInput = page.getByRole("textbox", { name: "Deck name", exact: true });
  await titleInput.fill(renamedTitle);
  await titleInput.press("Enter");
  await expect.poll(() => submitted.length).toBe(1);

  // Leave through the primary navigation, which does not wait for the save. The
  // acknowledged head then changes while this workspace is hidden and stale.
  await page.getByRole("navigation").getByRole("link", { name: "Cards", exact: true }).click();
  await expect(page).toHaveURL(/#cards$/);
  releaseFirst();
  await expect
    .poll(
      async () =>
        ((await (await page.request.get(`/api/decks/${document.deckId}`)).json()) as { document: DeckDocument })
          .document.version.versionId,
    )
    .not.toBe(document.version.versionId);
  const current = (
    (await (await page.request.get(`/api/decks/${document.deckId}`)).json()) as {
      document: DeckDocument;
    }
  ).document;
  expect(current.version.title).toBe(renamedTitle);

  // Reopening paints the retained cards, so its edits must wait for the slow read.
  let releaseRead!: () => void;
  const readHeld = new Promise<void>((resolve) => {
    releaseRead = resolve;
  });
  await page.route(`**/api/decks/${document.deckId}`, async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    await readHeld;
    return route.continue();
  });
  await page.getByRole("navigation").getByRole("link", { name: "Decks", exact: true }).click();
  await expect(page.locator(".deck-library")).toBeVisible();
  await page.locator(".deck-tile").filter({ hasText: document.version.title }).first().click();
  await openEditableList(page);
  await expect(page.locator(".deck-content")).toBeVisible();
  const refreshState = page.locator(".deck-save-state.deck-validation-saved");
  await expect(refreshState).toHaveText("Refreshing deck…");
  const increase = row.getByRole("button", { name: `Increase ${name} quantity` });
  await expect(increase).toBeDisabled();
  await expect(row.locator(".deck-entry-quantity-trigger")).toBeDisabled();
  await expect(row.getByRole("button", { name: `Decrease ${name} quantity` })).toBeDisabled();
  await expect(page.getByRole("button", { name: "Edit deck name", exact: true })).toBeDisabled();

  // Ctrl+Z must not send the retained rename's document step against the stale head.
  await page.locator("body").press("Control+z");
  await page.waitForTimeout(500);
  expect(submitted).toHaveLength(1);
  await expect(page.locator(".deck-save-failure")).toHaveCount(0);

  releaseRead();
  await expect(refreshState).toHaveText("All changes saved");
  await expect(increase).toBeEnabled();
  await activateQuantity(increase);
  await expect(row.locator(".deck-entry-live-quantity")).toHaveText("2");
  await waitSaved(page);
  await expect(page.locator(".deck-save-failure")).toHaveCount(0);
  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
  // The waiting edit wrote against the head the reload just displayed, never the stale one.
  expect(submitted).toHaveLength(2);
  expect(submitted[0]?.expectedActiveVersionId).toBe(document.version.versionId);
  expect(submitted[1]?.expectedActiveVersionId).toBe(current.version.versionId);
  const after = (
    (await (await page.request.get(`/api/decks/${document.deckId}`)).json()) as {
      document: DeckDocument;
    }
  ).document;
  expect(after.version.entries.find((item) => item.entryId === entry.entryId)?.quantity).toBe(2);
});

test("Switching decks asks about the first deck's unsaved edit, and Save writes it while the next deck loads", async ({
  page,
}, testInfo) => {
  const first = await seedDeck(page, `Flush first ${testInfo.project.name} ${Date.now()}`);
  const second = await seedDeck(page, `Flush second ${testInfo.project.name} ${Date.now()}`);
  const entry = first.document.version.entries.find((item) => item.board === "mainboard" && item.quantity === 1)!;
  const submitted: Array<{ expectedActiveVersionId: string }> = [];
  await page.route(`**/api/decks/${first.document.deckId}/versions`, (route) => {
    if (route.request().method() === "POST") submitted.push(route.request().postDataJSON());
    return route.continue();
  });
  let releaseRead!: () => void;
  const readHeld = new Promise<void>((resolve) => {
    releaseRead = resolve;
  });
  let secondReads = 0;
  await page.route(`**/api/decks/${second.document.deckId}`, async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    secondReads += 1;
    await readHeld;
    return route.continue();
  });
  await page.goto(`/#decks/${first.document.deckId}`);
  // No Save timer: this spec answers the leave dialog itself.
  await page.getByRole("button", { name: "Build mode", exact: true }).click();
  await page.getByRole("combobox", { name: "View", exact: true }).selectOption("columns");
  const row = page.locator(`[data-entry-id="${entry.entryId}"]`);
  await activateQuantity(row.getByRole("button", { name: `Increase ${name} quantity` }));
  // Build mode keeps the edit as a draft, so leaving asks; Save must persist the first deck's own
  // base before the second deck's read starts.
  await page.evaluate((deckId) => {
    window.location.hash = `decks/${deckId}`;
  }, second.document.deckId);
  expect(submitted).toHaveLength(0);
  await page
    .getByRole("dialog", { name: "Unsaved changes" })
    .getByRole("button", { name: "Save", exact: true })
    .click();
  await expect.poll(() => secondReads).toBe(1);
  await expect.poll(() => submitted.length).toBe(1);
  expect(submitted[0]?.expectedActiveVersionId).toBe(first.document.version.versionId);
  await expect
    .poll(
      async () =>
        (
          (await (await page.request.get(`/api/decks/${first.document.deckId}`)).json()) as {
            document: DeckDocument;
          }
        ).document.version.revision,
    )
    .toBe(first.document.version.revision + 1);
  const saved = (
    (await (await page.request.get(`/api/decks/${first.document.deckId}`)).json()) as {
      document: DeckDocument;
    }
  ).document;
  expect(saved.version.entries.find((item) => item.entryId === entry.entryId)?.quantity).toBe(2);
  await expect(page.locator(".deck-message")).toHaveCount(0);
  await expect(page.locator(".deck-action-notice")).toHaveCount(0);
  await expect(page.locator(".deck-save-failure")).toHaveCount(0);

  releaseRead();
  await expect(page.locator(".deck-content")).toBeVisible();
  await expect(page.getByRole("heading", { name: second.document.version.title, exact: true })).toBeVisible();
});

test("Legality findings name their cards and clicking one focuses its deck row", async ({ page }, testInfo) => {
  const { document } = await seedDeck(page, `Finding cards ${testInfo.project.name} ${Date.now()}`);
  const entry = document.version.entries.find((item) => item.board === "mainboard" && item.quantity === 1)!;
  if (entry.identity.state !== "known") throw new Error("fixture entry must have a known identity");
  const { oracleId } = entry.identity;
  const profileId = "commander-fixture-v1";
  const snapshot = "10000000-0000-4000-8000-000000000003";
  const finding = { state: "illegal", reason: "commander-eligibility", profileId, scope: "card" };
  await page.route(`**/api/decks/${document.deckId}/legality?*`, (route) =>
    route.fulfill({
      json: {
        state: "evaluated",
        deckId: document.deckId,
        deckVersionId: document.version.versionId,
        deckRevision: document.version.revision,
        profileId,
        effectiveDate: "2026-09-25",
        catalogSnapshotId: snapshot,
        result: {
          schemaVersion: 1,
          state: "illegal",
          profileId,
          effectiveDate: "2026-09-25",
          catalogSnapshotId: snapshot,
          findings: [
            { ...finding, oracleId },
            { state: "illegal", reason: "commander-count", profileId, scope: "deck" },
          ],
        },
      },
    }),
  );
  await page.goto(`/#decks/${document.deckId}`);
  await page.getByRole("button", { name: "Validation report" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.locator(".deck-legality-card")).toHaveCount(1);
  await dialog.locator(".deck-legality-card").click();
  await expect(dialog).toHaveCount(0);
  // The fixture repeats one card across entries; the first in deck order takes focus.
  await expect(page.locator(".deck-entry-row:focus")).toHaveCount(1);
});

test("Collections first run shows No Results and keeps Import available through Collection options", async ({
  page,
}) => {
  await page.goto("/#collection");
  await expect(page.locator("#collection-overview-title")).toBeVisible();
  await expect(page.getByRole("button", { name: "Import a ManaBox CSV" })).toHaveCount(0);
  await page.route("**/api/collection/named/collections", async (route) => {
    await route.fulfill({ json: { state: "available", collections: [] } });
  });
  await page.reload();
  await expect(page.getByRole("heading", { name: "No binders yet", exact: true })).toBeVisible();
  await revealCollectionImport(page);
  await expect(page.locator("dialog.collection-import-sheet")).toBeVisible();
  await expect(page.getByRole("button", { name: "Import a ManaBox CSV" })).toHaveCount(0);
});

test("Deck save failure keeps the edits and offers Retry or Discard", async ({ page }, testInfo) => {
  const { document } = await seedDeck(page, `Save failure ${testInfo.project.name} ${Date.now()}`);
  let posts = 0;
  let fail = true;
  await page.route(`**/api/decks/${document.deckId}/versions`, (route) => {
    if (route.request().method() !== "POST") return route.continue();
    posts += 1;
    if (fail) return route.fulfill({ status: 503, json: { error: "Fixture save offline" } });
    return route.continue();
  });
  await page.goto(`/#decks/${document.deckId}`);
  await openEditableList(page);
  const entry = document.version.entries.find((item) => item.board === "mainboard" && item.quantity === 1)!;
  const row = page.locator(`[data-entry-id="${entry.entryId}"]`);
  const quantity = (n: number) => row.locator(".deck-entry-live-quantity").filter({ hasText: new RegExp(`^${n}$`) });
  const increase = row.getByRole("button", { name: `Increase ${name} quantity` });
  await activateQuantity(increase);
  const failure = page.getByRole("alert").filter({ hasText: "Fixture save offline" });
  await expect(failure).toBeVisible();
  await expect(quantity(2)).toHaveCount(1);
  // Further edits are refused with a message rather than lost silently or thrown.
  await activateQuantity(increase);
  await expect(page.getByRole("alert").filter({ hasText: "Save or discard them" })).toBeVisible();
  await expect(quantity(2)).toHaveCount(1);
  // Retry resubmits once; a second failure keeps the edits.
  await failure.getByRole("button", { name: "Retry" }).click();
  await expect(failure).toBeVisible();
  expect(posts).toBe(2);
  await expect(quantity(2)).toHaveCount(1);
  fail = false;
  await failure.getByRole("button", { name: "Retry" }).click();
  await waitSaved(page);
  expect(posts).toBe(3);
  await expect(failure).toHaveCount(0);
  await expect(quantity(2)).toHaveCount(1);
  // Discard drops the kept edits and shows the saved deck.
  fail = true;
  await activateQuantity(increase);
  await expect(failure).toBeVisible();
  await failure.getByRole("button", { name: "Discard" }).click();
  await expect(failure).toHaveCount(0);
  await expect(quantity(2)).toHaveCount(1);
  await waitSaved(page);
  expect(posts).toBe(4);
});

test("Deck save buffer flushes pending clicks before leaving and protects a reload", async ({ page }, testInfo) => {
  const { document } = await seedDeck(page, `Flush lands ${testInfo.project.name} ${Date.now()}`);
  const entry = document.version.entries.find((item) => item.board === "mainboard" && item.quantity === 1)!;
  await page.goto(`/#decks/${document.deckId}`);
  // No Save timer: this spec answers the leave dialog itself, so the pending
  // click is still in the buffer when leaving and reloading.
  await openEditableList(page, { autoSave: false });
  const add = page
    .locator(`[data-entry-id="${entry.entryId}"]`)
    .getByRole("button", { name: `Increase ${name} quantity` })
    .first();
  await activateQuantity(add);
  await expect(page.locator("[data-save-state]")).toHaveAttribute("data-save-state", "unsaved");
  // Leaving with a pending click asks first; Save flushes it before the directory opens.
  const allDecks = page.getByRole("button", { name: "Back to decks", exact: true });
  await allDecks.click();
  await page
    .getByRole("dialog", { name: "Unsaved changes" })
    .getByRole("button", { name: "Save", exact: true })
    .click();
  await expect(page).toHaveURL(/#decks$/);
  await expect
    .poll(async () => {
      const saved = (await (await page.request.get(`/api/decks/${document.deckId}`)).json()).document as DeckDocument;
      return saved.version.entries.find((item) => item.entryId === entry.entryId)?.quantity;
    })
    .toBe(2);
  await page.getByRole("button", { name: `${document.version.title} Commander deck` }).click();
  await openEditableList(page, { autoSave: false });
  await activateQuantity(add);
  await expect(page.locator("[data-save-state]")).toHaveAttribute("data-save-state", "unsaved");
  if (testInfo.project.name === "chromium-desktop") {
    const dialogPromise = page.waitForEvent("dialog");
    // Dismissing the beforeunload dialog cancels the navigation, so its load
    // never settles; wait for the draft to still be there instead.
    void page.reload().catch(() => undefined);
    const dialog = await dialogPromise;
    expect(dialog.type()).toBe("beforeunload");
    await dialog.dismiss();
    await expect(page.locator("[data-save-state]")).toHaveAttribute("data-save-state", "unsaved");
  }
  await waitSaved(page);
  await page.reload();
  const reopened = (await (await page.request.get(`/api/decks/${document.deckId}`)).json()).document as DeckDocument;
  expect(reopened.version.entries.find((item) => item.entryId === entry.entryId)?.quantity).toBe(3);
});

test("Deck save buffer reconciles an uncertain committed write without replaying queued clicks", async ({
  page,
}, testInfo) => {
  const { document } = await seedDeck(page, `Failed lands ${testInfo.project.name} ${Date.now()}`);
  const entry = document.version.entries.find((item) => item.board === "mainboard" && item.quantity === 1)!;
  const versionCount = async () =>
    ((await (await page.request.get(`/api/decks/${document.deckId}/versions`)).json()).versions as unknown[]).length;
  const historyBefore = await versionCount();
  let posts = 0;
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(`**/api/decks/${document.deckId}/versions`, async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    posts++;
    if (posts !== 1) return route.continue();
    const response = await route.fetch();
    expect(response.ok()).toBe(true);
    await pending;
    return route.fulfill({ status: 503, json: { error: "Save response unavailable" } });
  });
  await page.goto(`/#decks/${document.deckId}`);
  await openEditableList(page);
  const row = page.locator(`[data-entry-id="${entry.entryId}"]`);
  const add = row.getByRole("button", { name: `Increase ${name} quantity` });
  await activateQuantity(add);
  try {
    await expect(page.locator("[data-save-state]")).toHaveAttribute("data-save-state", "saving");
    await activateQuantity(add);
    await activateQuantity(add);
    await expect(row.locator(".deck-entry-live-quantity")).toHaveText("4");
  } finally {
    release();
  }
  const failure = page.getByRole("alert").filter({ hasText: "Save response unavailable" });
  await expect(failure).toBeVisible();
  // The read-back finds the first write as the exact successor, so only the later clicks are still pending.
  await expect(failure).toContainText("Your earlier save went through");
  await expect(row.locator(".deck-entry-live-quantity")).toHaveText("4");
  expect(posts).toBe(1);
  expect(await versionCount()).toBe(historyBefore + 1);
  // Discard reconciles through a fresh read: the first write did commit, so the deck shows 2.
  await failure.getByRole("button", { name: "Discard" }).click();
  await expect(row.locator(".deck-entry-live-quantity")).toHaveText("2");
  await activateQuantity(add);
  await waitSaved(page);
  await expect(row.locator(".deck-entry-live-quantity")).toHaveText("3");
  expect(posts).toBe(2);
  expect(await versionCount()).toBe(historyBefore + 2);
  const original = (
    await (await page.request.get(`/api/decks/${document.deckId}/versions/${document.version.versionId}`)).json()
  ).document as DeckDocument;
  expect(original.version.entries).toEqual(document.version.entries);
});

test("Deck quantity can be edited in place without changing its resting appearance @mobile", async ({
  page,
}, testInfo) => {
  const { document } = await seedDeck(page, `Inline quantity ${testInfo.project.name} ${Date.now()}`);
  const entry = document.version.entries.find((item) => item.board === "mainboard" && item.quantity === 1)!;
  await page.goto(`/#decks/${document.deckId}`);
  await openEditableList(page);
  const row = page.locator(`[data-entry-id="${entry.entryId}"]`);
  const trigger = row.getByRole("button", { name: `Edit ${name} quantity` });
  const input = row.getByRole("textbox", { name: `Edit ${name} quantity` });
  await expect(input).toHaveCount(0);
  await activateQuantity(trigger);
  await expect(input).toBeFocused();
  await input.fill("37");
  await input.press("Enter");
  await expect(row.locator(".deck-entry-live-quantity")).toHaveText("37");
  await activateQuantity(row.getByRole("button", { name: `Increase ${name} quantity` }));
  await expect(row.locator(".deck-entry-live-quantity")).toHaveText("38");
  await waitSaved(page);
  const saved = (await (await page.request.get(`/api/decks/${document.deckId}`)).json()).document as DeckDocument;
  expect(saved.version.entries.find((item) => item.entryId === entry.entryId)?.quantity).toBe(38);
  expect(saved.version.entries.filter((item) => item.entryId !== entry.entryId)).toEqual(
    document.version.entries.filter((item) => item.entryId !== entry.entryId),
  );
  await trigger.focus();
  await page.keyboard.press("Enter");
  await input.fill("99");
  await input.press("Escape");
  await expect(row.locator(".deck-entry-live-quantity")).toHaveText("38");
  await activateQuantity(trigger);
  await input.fill("1.5");
  await input.press("Enter");
  await expect(row.getByRole("alert")).toHaveText("Enter a whole number from 0 to 10,000.");
  await input.focus();
  await input.fill("");
  await input.press("Enter");
  await expect(row.getByRole("alert")).toBeVisible();
  await input.focus();
  await input.fill("23");
  await page.getByRole("searchbox", { name: "Search cards to add" }).click();
  await expect(row.locator(".deck-entry-live-quantity")).toHaveText("23");
  await activateQuantity(trigger);
  await input.fill("22");
  await activateQuantity(row.getByRole("button", { name: `Increase ${name} quantity` }));
  await expect(row.locator(".deck-entry-live-quantity")).toHaveText("23");
  await waitSaved(page);
  for (const view of ["List", "Columns"]) {
    await page.getByRole("button", { name: "Build mode", exact: true }).click();
    await page.getByRole("button", { name: view, exact: true }).click();
    await openEditableList(page);
    const unchanged = await row.locator(".deck-entry-live-quantity").evaluate((element) => {
      const before = element.getBoundingClientRect();
      const button = element.querySelector("button")!;
      const text = globalThis.document.createTextNode(button.textContent!);
      button.replaceWith(text);
      const after = element.getBoundingClientRect();
      text.replaceWith(button);
      return { width: [before.width, after.width], height: [before.height, after.height] };
    });
    // Touch targets deliberately make the mobile button larger than its text.
    if (testInfo.project.name === "chromium-desktop") {
      expect(unchanged.width[0]).toBeCloseTo(unchanged.width[1]!, 1);
      expect(unchanged.height[0]).toBeCloseTo(unchanged.height[1]!, 1);
    }
  }
  if (testInfo.project.name === "chromium-desktop") {
    await row.hover();
    // Clicking during the reveal transition can scroll the moving target under the sticky header.
    await expect(row.locator(".deck-entry-edit-controls")).toHaveCSS("transform", "matrix(1, 0, 0, 1, 0, 0)");
  }
  await activateQuantity(trigger);
  await input.fill("0");
  await input.press("Enter");
  await expect(row).toHaveCount(0);
  await waitSaved(page);
  await page.locator(".deck-history-disclosure summary").click();
  await page.locator("#deck-version-history").selectOption(document.version.versionId);
  await expect(row).toHaveCount(1);
  await expect(row.getByRole("button", { name: `Edit ${name} quantity` })).toHaveCount(0);
  const original = (
    await (await page.request.get(`/api/decks/${document.deckId}/versions/${document.version.versionId}`)).json()
  ).document as DeckDocument;
  expect(original.version.entries).toEqual(document.version.entries);
});

test("Flavor-name search adds the matched printing", async ({ page }, testInfo) => {
  const flavor = "Plankton, Tiny Tyrant";
  const health = await (await page.request.get("/api/health")).json();
  const headers = { Origin: "http://127.0.0.1:4311", "x-mtg-tool-write-token": health.writeToken };
  const created = await page.request.post("/api/decks", {
    headers,
    data: { title: `Flavor ${testInfo.project.name} ${Date.now()}` },
  });
  expect(created.ok()).toBe(true);
  const { document } = (await created.json()) as { document: DeckDocument };
  const response = await (await page.request.get(`/api/cards/search?q=${encodeURIComponent(flavor)}`)).json();
  const match = response.matches[0];
  expect(match.matchedName).toBe(flavor);
  expect(match.flavorPrinting).toMatchObject({ setCode: "sld", collectorNumber: "1926" });
  expect(match.printingId).toBe("50000000-0000-4000-8000-000000001926");
  const oracleSearch = await (
    await page.request.get(`/api/cards/search?q=${encodeURIComponent("Skrelv, Defector Mite")}`)
  ).json();
  expect(oracleSearch.matches[0].matchKind).toBe("primary");
  const missing = await (await page.request.get("/api/cards/search?q=no-such-flavor-1593")).json();
  expect(missing.matches).toHaveLength(0);
  await page.goto("/#cards");
  await page.locator("#catalog-search").fill(flavor);
  const suggestion = page.locator(".search-results button").first();
  await expect(suggestion.locator("span").first()).toHaveText(flavor);
  await expect(suggestion).toContainText("Skrelv, Defector Mite");
  await expect(suggestion).toContainText("SLD #1926");
  await expect(suggestion.locator("img")).toHaveAttribute("src", /50000000-0000-4000-8000-000000001926/);
  await page.goto(`/#decks/${document.deckId}`);
  await openEditableList(page);
  await page.getByRole("searchbox", { name: "Search cards to add" }).fill(flavor);
  const result = page.locator(".deck-construction-results button").first();
  await expect(result.locator(".deck-construction-result-name")).toContainText(flavor);
  await expect(result).toContainText("Skrelv, Defector Mite");
  await expect(result).toContainText("SLD #1926");
  await expect(result.locator("img")).toHaveAttribute("src", /50000000-0000-4000-8000-000000001926/);
  await result.click();
  const row = page.locator(".deck-entry-row");
  await expect(row).toContainText(flavor);
  await expect(row).toContainText("Skrelv, Defector Mite");
  await waitSaved(page);
  const saved = (await (await page.request.get(`/api/decks/${document.deckId}`)).json()).document as DeckDocument;
  expect(saved.version.entries[0]?.printing).toMatchObject({ state: "printing", printingId: match.printingId });
});

test("Walkthrough first search result starts with a counted exact default printing and finish", async ({
  page,
}, testInfo) => {
  const health = await (await page.request.get("/api/health")).json();
  const headers = { Origin: "http://127.0.0.1:4311", "x-mtg-tool-write-token": health.writeToken };
  const title = `Search default ${testInfo.project.name} ${Date.now()}`;
  const created = await page.request.post("/api/decks", { headers, data: { title } });
  expect(created.ok()).toBe(true);
  const { document } = (await created.json()) as { document: DeckDocument };
  // The English image is intentionally missing; this printed-name result
  // selects the sourced Japanese printing with Normal/Foil support.
  const query = "フィクスチャー";
  const { matches } = await (
    await page.request.get(`/api/cards/search?q=${encodeURIComponent(query)}&limit=10`)
  ).json();
  const selected = matches[0];
  const selectedId = selected.preview?.printingId ?? selected.printingId;
  expect(selected.defaultFinish).toBe("nonfoil");
  await page.goto(`/#decks/${document.deckId}`);
  await openEditableList(page);
  await page.getByRole("searchbox", { name: "Search cards to add" }).fill(query);
  const first = page.locator(".deck-construction-results button").first();
  await expect(first).toContainText("Fixture Dawn // Fixture Dusk");
  await first.click();
  const row = page.locator(".deck-entry-row");
  await expect(row).toHaveCount(1);
  await waitSaved(page);
  const saved = (await (await page.request.get(`/api/decks/${document.deckId}`)).json()).document as DeckDocument;
  expect(saved.version.entries[0]?.printing).toEqual({
    state: "printing",
    printingId: selectedId,
    finish: { state: "exact", value: "nonfoil" },
  });
  const { entryId } = saved.version.entries[0]!;
  const sheet = await openSheet(page, entryId);
  const printing = sheet.locator(`[data-printing-id="${selectedId}"]`);
  await expect(printing.getByRole("textbox", { name: /Regular .* quantity/ })).toHaveValue("1");
  await expect(sheet).not.toContainText("unassigned printing or finish");
  await printing.getByRole("button", { name: /Increase Regular .* quantity/ }).click();
  await expect(printing.getByRole("textbox", { name: /Regular .* quantity/ })).toHaveValue("2");
  await printing.getByRole("button", { name: /Increase Foil .* quantity/ }).click();
  await expect(printing.getByRole("textbox", { name: /Foil .* quantity/ })).toHaveValue("1");
  await expect(sheet).not.toContainText("unassigned printing or finish");
  await sheet.getByRole("button", { name: "Close printing choices" }).click();
  const history = await page.request.get(`/api/decks/${document.deckId}/versions/${saved.version.versionId}`);
  expect((await history.json()).document.version.entries).toEqual(saved.version.entries);
  await waitSaved(page);
  await page.reload();
  await page.goto("/#decks/" + document.deckId);
  await openEditableList(page);
  const reopened = await openSheet(page, entryId);
  const original = reopened.locator(`[data-printing-id="${selectedId}"]`);
  await expect(original.getByRole("textbox", { name: /Regular .* quantity/ })).toHaveValue("2");
  await expect(original.getByRole("textbox", { name: /Foil .* quantity/ })).toHaveValue("1");
  await expect(reopened).not.toContainText("unassigned printing or finish");
});

test("Deck add-card suggestions line up with the search input and clear the pinned boxes @mobile", async ({
  page,
}, testInfo) => {
  const { document } = await seedDeck(page, `Search alignment ${testInfo.project.name} ${Date.now()}`);
  await page.goto(`/#decks/${document.deckId}`);
  await openEditableList(page);
  await expect(page.locator(".deck-content")).toBeVisible();

  // Both pinned boxes open, so the list must clear the Collection and stats boxes too.
  await page.getByRole("button", { name: "Deck stats", exact: true }).click();
  await expect(page.locator(".deck-stats-pinned")).toBeVisible();
  const collection = page.getByRole("button", { name: "Collection", exact: true });
  if ((await collection.getAttribute("aria-pressed")) !== "true") await collection.click();
  await expect(page.locator("#deck-collection-panel")).toBeVisible();

  await page.getByRole("searchbox", { name: "Search cards to add" }).fill(name);
  const list = page.locator(".deck-construction-results");
  await expect(list.locator("button").first()).toBeVisible();

  const geometry = await page.evaluate(() => {
    type Box = { left: number; right: number; top: number; bottom: number; width: number };
    const box = (selector: string): Box | null => {
      const element = globalThis.document.querySelector(selector);
      if (!element) return null;
      const { left, right, top, bottom, width } = element.getBoundingClientRect();
      return { left, right, top, bottom, width };
    };
    const overlaps = (a: Box, b: Box) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
    // A pinned box scrolls inside .deck-top-panels; clip to the visible wrapper
    // before checking overlap so a scrolled-out part does not count.
    const clipped = (rect: Box, bounds: Box): Box => {
      const left = Math.max(rect.left, bounds.left);
      const right = Math.min(rect.right, bounds.right);
      const top = Math.max(rect.top, bounds.top);
      const bottom = Math.min(rect.bottom, bounds.bottom);
      return { left, right, top, bottom, width: right - left };
    };
    const input = box("#deck-card-search")!;
    const list = box(".deck-construction-results")!;
    const panels = box(".deck-top-panels");
    const stats = box(".deck-stats-pinned");
    const collectionPanel = box("#deck-collection-panel");
    const toggle = box(".deck-collection-toggle");
    return {
      input: { left: input.left, width: input.width, bottom: input.bottom },
      list: { left: list.left, right: list.right, top: list.top, width: list.width },
      panelsBottom: panels?.bottom ?? null,
      viewport: globalThis.document.documentElement.clientWidth,
      overlapsPanels: panels ? overlaps(list, panels) : false,
      overlapsStats: panels && stats ? overlaps(list, clipped(stats, panels)) : false,
      overlapsCollection: panels && collectionPanel ? overlaps(list, clipped(collectionPanel, panels)) : false,
      overlapsToggle: toggle ? overlaps(list, toggle) : false,
    };
  });

  // #532: the box used to start at the back arrow and span the whole bar.
  expect(Math.abs(geometry.list.left - geometry.input.left)).toBeLessThanOrEqual(0.5);
  expect(Math.abs(geometry.list.width - geometry.input.width)).toBeLessThanOrEqual(0.5);
  expect(geometry.list.top).toBeGreaterThanOrEqual(geometry.input.bottom);
  expect(geometry.list.top).toBeGreaterThanOrEqual(geometry.panelsBottom!);
  expect(geometry.list.left).toBeGreaterThanOrEqual(0);
  expect(geometry.list.right).toBeLessThanOrEqual(geometry.viewport);
  expect(geometry.overlapsPanels).toBe(false);
  expect(geometry.overlapsStats).toBe(false);
  expect(geometry.overlapsCollection).toBe(false);
  expect(geometry.overlapsToggle).toBe(false);
});

test("Deck add-card search lists an artless split card with its paper printing", async ({ page }, testInfo) => {
  const health = await (await page.request.get("/api/health")).json();
  const headers = { Origin: "http://127.0.0.1:4311", "x-mtg-tool-write-token": health.writeToken };
  const title = `Split card add ${testInfo.project.name} ${Date.now()}`;
  const created = await page.request.post("/api/decks", { headers, data: { title } });
  expect(created.ok()).toBe(true);
  const { document } = (await created.json()) as { document: DeckDocument };
  // The acceptance fixture deliberately leaves this printing without a scan;
  // search must still resolve the paper printing that import and Cards resolve.
  const { matches } = await (await page.request.get(`/api/cards/search?q=${encodeURIComponent(name)}&limit=10`)).json();
  expect(matches[0]).toMatchObject({ printingId: printingB, defaultFinish: "nonfoil" });
  expect(matches[0]?.preview).toBeUndefined();

  await page.goto(`/#decks/${document.deckId}`);
  await openEditableList(page);
  await page.getByRole("searchbox", { name: "Search cards to add" }).fill(name);
  const result = page.locator(".deck-construction-results button").first();
  await expect(result).toBeEnabled();
  await expect(result).toHaveText("Fixture Dawn // Fixture Dusk");
  await result.click();
  await expect(page.locator(".deck-entry-row")).toHaveCount(1);
  await waitSaved(page);
  const saved = (await (await page.request.get(`/api/decks/${document.deckId}`)).json()).document as DeckDocument;
  expect(saved.version.entries[0]?.printing).toEqual({
    state: "printing",
    printingId: printingB,
    finish: { state: "exact", value: "nonfoil" },
  });
});

test("Walkthrough pending card details say so and failures stay dismissible", async ({ page }, testInfo) => {
  const { document } = await seedDeck(page, `Dismiss details ${testInfo.project.name} ${Date.now()}`);
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/api/cards/printings?*", async (route) => {
    if (new URL(route.request().url()).searchParams.get("scope") !== "printing") return route.continue();
    await pending;
    await route.fulfill({ status: 503, json: { error: "Card detail fixture unavailable" } }).catch(() => {});
  });
  const url = `/#decks/${document.deckId}/printing/${printingA}`;
  const view = page.locator("dialog.card-view");
  const failed = page.getByRole("dialog", { name: "Card is unavailable", exact: true });
  try {
    await page.goto(url);
    await expect(view.getByRole("status")).toHaveText("Loading…");
    await expect(view.getByRole("alert")).toHaveCount(0);
  } finally {
    release();
  }
  await expect(failed.getByRole("alert")).toContainText("This card could not be opened.");
  const close = failed.getByRole("button", { name: "Close card" });
  await expect(close).toBeFocused();
  // Tab goes round inside the view.
  for (const next of ["Previous card", "Next card", "Retry", "Close card"]) {
    await page.keyboard.press("Tab");
    await expect(failed.getByRole("button", { name: next })).toBeFocused();
  }
  await close.click();
  await expect(view).toHaveCount(0);
  await expect(page).toHaveURL(new RegExp(`#decks/${document.deckId}$`));

  // Escape and backdrop still dismiss the failed load.
  for (const action of ["escape", "backdrop"] as const) {
    await page.goto(url);
    await expect(failed.getByRole("alert")).toContainText("This card could not be opened.");
    if (action === "escape") await page.keyboard.press("Escape");
    else await page.mouse.click(5, 5);
    await expect(view).toHaveCount(0);
    await expect(page).toHaveURL(new RegExp(`#decks/${document.deckId}$`));
  }
  await page.unroute("**/api/cards/printings?*");

  // A row without a printing looks its default one up first; a failed lookup stays dismissible too.
  const companion = page
    .locator('section[aria-label="Companion"]')
    .getByRole("button", { name: `View ${name} card details`, exact: true })
    .first();
  const dialog = page.getByRole("dialog", { name: "Card details", exact: true });
  await page.route("**/api/cards/printings?*", (route) =>
    new URL(route.request().url()).searchParams.has("oracleId")
      ? route.fulfill({ status: 503, json: { error: "Card detail fixture unavailable" } })
      : route.continue(),
  );
  for (const action of ["close", "escape", "backdrop"] as const) {
    await companion.click();
    await expect(dialog).toContainText("Card detail fixture unavailable");
    await expect(dialog.getByRole("button", { name: "Close", exact: true })).toBeFocused();
    if (action === "close") await dialog.getByRole("button", { name: "Close", exact: true }).click();
    else if (action === "escape") await page.keyboard.press("Escape");
    else await page.locator(".route-preview-status").click({ position: { x: 4, y: 4 } });
    await expect(dialog).toHaveCount(0);
    await expect(page).toHaveURL(new RegExp(`#decks/${document.deckId}$`));
  }
  await page.unroute("**/api/cards/printings?*");
  let releaseOracle!: () => void;
  let oracleSettled = false;
  const oraclePending = new Promise<void>((resolve) => {
    releaseOracle = resolve;
  });
  await page.route("**/api/cards/printings?*", async (route) => {
    if (!new URL(route.request().url()).searchParams.has("oracleId")) return route.continue();
    const response = await route.fetch();
    await oraclePending;
    await route.fulfill({ response }).catch(() => {});
    oracleSettled = true;
  });
  try {
    await companion.click();
    // No loading box while the oracle printing resolves, then the preview opens.
    await expect(dialog).toHaveCount(0);
    await expect(page.getByText("Loading card details")).toHaveCount(0);
    releaseOracle();
    await expect.poll(() => oracleSettled).toBe(true);
    await expect(page.getByRole("dialog", { name, exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(view).toHaveCount(0);
    await expect(page).toHaveURL(new RegExp(`#decks/${document.deckId}$`));
  } finally {
    releaseOracle();
  }
});

test("Walkthrough deletion uses the open review, reports failure immediately and leaves after commit @mobile", async ({
  page,
}, testInfo) => {
  const { document } = await seedDeck(page, `Delete feedback ${testInfo.project.name} ${Date.now()}`);
  const review = {
    version: 1,
    storeId: "fixture-store",
    generationId: "fixture-generation",
    dependencySetId: "a".repeat(64),
    activationSequence: "1",
    referenceEpoch: "2",
    gateRevision: "1",
    sourceSnapshotId: "fixture-source",
  };
  let fail = true;
  let blockDirectory = false;
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/api/decks", async (route) => {
    if (blockDirectory) await pending;
    const response = await route.fetch();
    await route.fulfill({
      response,
      json: { ...(await response.json()), catalogReview: { ...review, referenceEpoch: "1" } },
    });
  });
  await page.route(`**/api/decks/${document.deckId}`, async (route) => {
    if (route.request().method() === "DELETE") {
      expect(route.request().postDataJSON().expectedCatalogReview).toEqual(review);
      blockDirectory = true;
      if (fail) return route.fulfill({ status: 409, json: { error: "Fixture delete conflict" } });
      await pending;
      return route.fulfill({ status: 204, body: "" });
    }
    const response = await route.fetch();
    return route.fulfill({ response, json: { ...(await response.json()), catalogReview: review } });
  });
  try {
    await page.goto(`/#decks/${document.deckId}`);
    const openRemove = () => openDeckAction(page, "Delete");
    // An unregistered deck asks once in a sheet; the delete runs after that confirmation.
    const confirmDelete = async () => {
      await (await openRemove()).click();
      await page
        .getByRole("dialog", { name: /^Delete Delete feedback/ })
        .getByRole("button", { name: "Delete", exact: true })
        .click();
    };
    await confirmDelete();
    const notice = page.getByRole("alert").filter({ hasText: "Fixture delete conflict" });
    await expect(notice).toBeInViewport();
    await notice.getByRole("button", { name: "Dismiss" }).click();
    await expect(notice).toHaveCount(0);
    await expect(await openRemove()).not.toHaveAttribute("aria-disabled", "true");
    await page.keyboard.press("Escape");
    fail = false;
    await confirmDelete();
    await page.getByRole("button", { name: "Deck actions", exact: true }).click();
    const deleting = page.getByRole("menuitem", { name: "Deleting…", exact: true });
    await expect(deleting).toHaveAttribute("aria-disabled", "true");
    release();
    await expect(page).toHaveURL(/#decks$/);
  } finally {
    release();
    // Drain the released directory response before the context disposes its body.
    await page.unrouteAll({ behavior: "wait" });
  }
});

test("Walkthrough creation exposes errors in its dialog and opens before directory refresh", async ({
  page,
}, testInfo) => {
  let fail = true;
  let created = false;
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/api/decks", async (route) => {
    if (route.request().method() === "POST") {
      if (fail) return route.fulfill({ status: 503, json: { error: "Fixture creation unavailable" } });
      created = true;
      return route.continue();
    }
    if (created) await pending;
    return route.continue();
  });
  try {
    await page.goto("/#decks");
    await page.getByRole("button", { name: /^(Create new Deck|Create new deck)$/ }).click();
    const dialog = page.getByRole("dialog", { name: "Create new deck" });
    const title = `Creation recovery ${testInfo.project.name} ${Date.now()}`;
    await dialog.getByRole("textbox", { name: "Deck name" }).fill(title);
    await dialog.getByRole("button", { name: "Create", exact: true }).click();
    await expect(dialog.getByRole("alert")).toHaveText("Fixture creation unavailable");
    fail = false;
    await dialog.getByRole("button", { name: "Create", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByRole("heading", { name: title, exact: true })).toBeVisible();
    // The Create sheet's trigger is gone on the detail screen; focus moves to its first control.
    await expect(page.getByRole("button", { name: "Back to decks", exact: true })).toBeFocused();
    expect(await page.evaluate(() => document.activeElement !== document.body)).toBe(true);
  } finally {
    release();
  }
});

test("Walkthrough create sheet Cancel returns focus and the toolbar Import still opens", async ({ page }) => {
  await page.goto("/#decks");
  const trigger = page.getByRole("button", { name: /^(Create new Deck|Create new deck)$/ });
  const create = page.getByRole("dialog", { name: "Create new deck" });
  await trigger.click();
  await create.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(create).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await page.getByRole("button", { name: "Import", exact: true }).click();
  const importDialog = page.getByRole("dialog", { name: "Import a deck" });
  await expect(importDialog).toBeVisible();
  await expect(importDialog.locator(":focus")).toHaveCount(1);
});

test("New deck sheet counts Deck N, shows Commander and stays axe-clean at 1280/390 @mobile", async ({ page }) => {
  const directory = (await (await page.request.get("/api/decks")).json()) as { decks: unknown[] };
  const expectedName = `Deck ${directory.decks.length + 1}`;
  await page.goto("/#decks");
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await page.getByRole("button", { name: /^(Create new Deck|Create new deck)$/ }).click();
    const sheet = page.getByRole("dialog", { name: "Create new deck" });
    const name = sheet.getByRole("textbox", { name: "Deck name" });
    await expect(name).toHaveValue(expectedName);
    await expect(name).toBeFocused();
    await expect(sheet.getByLabel("Deck format")).toHaveValue("commander-paper-multiplayer");
    await expect(sheet.getByRole("button", { name: "Create", exact: true })).toBeEnabled();
    await expect(sheet.getByRole("button", { name: "Cancel", exact: true })).toBeVisible();
    const violations = (await new AxeBuilder({ page }).include(".collection-import-sheet").analyze()).violations;
    expect(violations.filter(({ impact }) => impact === "critical" || impact === "serious")).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.keyboard.press("Escape");
    await expect(sheet).toBeHidden();
  }
});

test("A created deck focuses its back button even when the detail load fails", async ({ page }, testInfo) => {
  await holdAnimationFrames(page);
  let releaseCreate!: () => void;
  const createGate = new Promise<void>((resolve) => {
    releaseCreate = resolve;
  });
  await page.route("**/api/decks", async (route) => {
    if (route.request().method() === "POST") await createGate;
    return route.continue();
  });
  await page.route("**/api/decks/*", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (route.request().method() === "GET" && /^\/api\/decks\/[0-9a-f-]{36}$/u.test(path)) {
      return route.fulfill({ status: 503, json: { error: "Fixture detail load failed" } });
    }
    return route.continue();
  });
  await page.goto("/#decks");
  await page.getByRole("button", { name: /^(Create new Deck|Create new deck)$/ }).click();
  const dialog = page.getByRole("dialog", { name: "Create new deck" });
  await dialog
    .getByRole("textbox", { name: "Deck name" })
    .fill(`Failed load ${testInfo.project.name} ${Date.now().toString(36)}`);
  await dialog.getByRole("button", { name: "Create", exact: true }).click();
  await page.evaluate(() => {
    (window as Window & { __holdRaf?: boolean }).__holdRaf = true;
  });
  releaseCreate();
  await expect(page.getByRole("alert").filter({ hasText: "Fixture detail load failed" }).first()).toBeVisible();
  await page.evaluate(() => {
    const state = window as Window & { __holdRaf?: boolean; __releaseRaf?: () => void };
    state.__holdRaf = false;
    state.__releaseRaf?.();
  });
  await expect(page.getByRole("button", { name: "Back to decks", exact: true })).toBeFocused();
});

test("A created deck keeps focus on the back arrow when its detail loads", async ({ page }, testInfo) => {
  // Hold the detail read so the top-left arrow mounts and takes focus first,
  // then confirm the move into the pinned bar does not drop focus to <body>.
  let release!: () => void;
  const detailGate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/api/decks/*", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (route.request().method() === "GET" && /^\/api\/decks\/[0-9a-f-]{36}$/u.test(path)) await detailGate;
    return route.continue();
  });
  await page.goto("/#decks");
  await page.getByRole("button", { name: /^(Create new Deck|Create new deck)$/ }).click();
  const dialog = page.getByRole("dialog", { name: "Create new deck" });
  await dialog
    .getByRole("textbox", { name: "Deck name" })
    .fill(`Loaded focus ${testInfo.project.name} ${Date.now().toString(36)}`);
  await dialog.getByRole("button", { name: "Create", exact: true }).click();
  const back = page.getByRole("button", { name: "Back to decks", exact: true });
  await expect(back).toBeFocused();
  release();
  await expect(page.locator(".deck-content")).toBeVisible();
  await expect(back).toBeFocused();
  expect(await page.evaluate(() => document.activeElement !== document.body)).toBe(true);
});

test("A focused back arrow does not carry focus into the next deck", async ({ page }, testInfo) => {
  const health = await (await page.request.get("/api/health")).json();
  const headers = { Origin: "http://127.0.0.1:4311", "x-mtg-tool-write-token": health.writeToken };
  const stamp = Date.now().toString(36);
  const firstTitle = `Focus carry A ${testInfo.project.name} ${stamp}`;
  const secondTitle = `Focus carry B ${testInfo.project.name} ${stamp}`;
  const first = (await (await page.request.post("/api/decks", { headers, data: { title: firstTitle } })).json())
    .document.deckId as string;
  const second = (await (await page.request.post("/api/decks", { headers, data: { title: secondTitle } })).json())
    .document.deckId as string;

  await page.goto(`/#decks/${first}`);
  const back = page.getByRole("button", { name: "Back to decks", exact: true });
  await expect(page.locator(".deck-content")).toBeVisible();
  await back.focus();
  await back.click();
  await expect(page.locator(".deck-library")).toBeVisible();

  // Hold the next deck's detail read so its arrow mounts top-left first.
  let release!: () => void;
  const detailGate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(`**/api/decks/${second}`, async (route) => {
    if (route.request().method() === "GET") await detailGate;
    return route.continue();
  });
  await page.getByRole("button", { name: `${secondTitle} Commander deck Commander not set`, exact: true }).click();
  await expect(back).toBeVisible();
  release();
  await expect(page.locator(".deck-content")).toBeVisible();
  // The previous deck's focus must not follow; the tile's own focus is gone.
  await expect(back).not.toBeFocused();
});

test("A created-deck focus target does not follow a later deck open", async ({ page }, testInfo) => {
  // Leave the new deck's route before it renders: the app never sees the
  // created deck's hash, so no detail screen or focus effect starts for it.
  await page.addInitScript(() => {
    const state = window as Window & { __skipCreatedDeckHash?: boolean; __skippedCreatedDeck?: boolean };
    window.addEventListener(
      "hashchange",
      (event) => {
        if (!state.__skipCreatedDeckHash) return;
        if (!/^#decks\/[0-9a-f-]{36}$/u.test(window.location.hash)) return;
        state.__skipCreatedDeckHash = false;
        state.__skippedCreatedDeck = true;
        event.stopImmediatePropagation();
        window.location.hash = "#decks";
      },
      true,
    );
  });
  const health = await (await page.request.get("/api/health")).json();
  const headers = { Origin: "http://127.0.0.1:4311", "x-mtg-tool-write-token": health.writeToken };
  const existingTitle = `Existing deck ${testInfo.project.name} ${Date.now().toString(36)}`;
  const existing = await page.request.post("/api/decks", { headers, data: { title: existingTitle } });
  expect(existing.ok()).toBe(true);
  await page.goto("/#decks");
  const existingTile = page.getByRole("button", { name: new RegExp(existingTitle, "i") }).first();
  await expect(existingTile).toBeVisible();
  await page.evaluate(() => {
    (window as Window & { __skipCreatedDeckHash?: boolean }).__skipCreatedDeckHash = true;
  });
  await page.getByRole("button", { name: /^(Create new Deck|Create new deck)$/ }).click();
  const dialog = page.getByRole("dialog", { name: "Create new deck" });
  await dialog
    .getByRole("textbox", { name: "Deck name" })
    .fill(`Abandoned ${testInfo.project.name} ${Date.now().toString(36)}`);
  await dialog.getByRole("button", { name: "Create", exact: true }).click();
  await expect
    .poll(() =>
      page.evaluate(() => (window as Window & { __skippedCreatedDeck?: boolean }).__skippedCreatedDeck === true),
    )
    .toBe(true);

  await existingTile.click();
  await expect(page.getByRole("heading", { name: existingTitle, exact: true })).toBeVisible();
  const back = page.getByRole("button", { name: "Back to decks", exact: true });
  await expect(back).toBeVisible();
  await expect(back).not.toBeFocused();
});

test("Walkthrough Invalid lists every issue in a visible, collapsible block", async ({ page }, testInfo) => {
  const seeded = await seedDeck(page, `Invalid reasons ${testInfo.project.name} ${Date.now()}`);
  // The header only offers Invalid at 100 playable cards with a Commander.
  const entries: DeckEntry[] = Array.from({ length: 100 }, (_, index) => ({
    entryId: randomUUID(),
    quantity: 1,
    board: index === 0 ? "commander" : "mainboard",
    name: index === 0 ? "Fixture Commander" : `Fixture Card ${index}`,
    identity: { state: "unknown", unresolvedId: randomUUID(), reason: "unresolved" },
    printing: { state: "unlocked" },
  })) as DeckEntry[];
  const completed = await page.request.post(`/api/decks/${seeded.document.deckId}/versions`, {
    headers: seeded.headers,
    data: {
      document: { ...seeded.document, version: { ...seeded.document.version, entries } },
      expectedActiveVersionId: seeded.document.version.versionId,
    },
  });
  expect(completed.ok(), await completed.text()).toBe(true);
  const document = (await completed.json()).document as DeckDocument;
  await page.route(`**/api/decks/${document.deckId}`, async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    return route.fulfill({
      response,
      json: {
        ...body,
        document: {
          ...body.document,
          checks: {
            ...body.document.checks,
            validation: {
              state: "evaluated",
              deckId: document.deckId,
              deckVersionId: body.document.version.versionId,
              deckRevision: document.version.revision,
              result: {
                schemaVersion: 1,
                state: "invalid",
                format: "commander-paper-multiplayer",
                playableQuantity: 100,
                requiredPlayableQuantity: 100,
                issues: ["duplicate-name", "off-color"],
              },
            },
          },
        },
      },
    });
  });
  await page.goto(`/#decks/${document.deckId}`);
  const summary = page.getByRole("region", { name: "Deck validation summary" });
  const block = summary.locator(".deck-issues");
  const lines = block.locator(".deck-issues-list li");
  await expect(summary.locator(".deck-validation-state--invalid")).toHaveText("Not legal · 2 issues");
  await expect(summary.locator(".deck-validation-popover")).toHaveCount(0);
  await expect(block.locator(".deck-issues-label")).toHaveText("Issues 2");
  await expect(lines).toHaveText(["A card has more copies than this deck allows."]);
  const toggle = block.locator(".deck-issues-toggle");
  await expect(toggle).toHaveText("Show 1 more");
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(toggle).toHaveText("Show less");
  await expect(lines).toHaveText([
    "A card has more copies than this deck allows.",
    "A card is outside the Commander's color identity.",
  ]);
  await expect(toggle).toHaveAttribute("aria-controls", (await block.locator(".deck-issues-list").getAttribute("id"))!);
});

test("Walkthrough printing counts and finish order reflect the whole saved version", async ({ page }, testInfo) => {
  const { document, headers } = await seedDeck(page, `Walkthrough ${testInfo.project.name} ${Date.now()}`);
  const entry = document.version.entries.find(
    (item) =>
      item.board === "mainboard" &&
      item.printing.state === "printing" &&
      item.printing.finish.state === "exact" &&
      item.printing.finish.value === "nonfoil",
  )!;
  const url = `/#decks/${document.deckId}/printing/${printingA}?entry=${entry.entryId}`;
  // Reverse provider order for a multi-finish foreign printing; keep exact identities.
  await page.route(/\/api\/cards\/(?:printing-picker\?|printings\?.*scope=oracle\b)/, async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    body.variants.reverse();
    await route.fulfill({ response, json: body });
  });
  await page.goto(`/#decks/${document.deckId}`);
  await openEditableList(page, { autoSave: false });
  const sheet = await openSheet(page, entry.entryId);
  const cardA = sheet.locator(`[data-printing-id="${printingA}"]`);
  const cardB = sheet.locator(`[data-printing-id="${printingB}"]`);
  const count = (card: typeof cardA, finish: string) =>
    card
      .locator(".deck-printing-sheet-finish")
      .filter({ has: page.locator("strong", { hasText: new RegExp(`^${finish}$`) }) })
      .locator(".deck-printing-count");
  await expect(cardA.locator(".deck-printing-sheet-finish strong")).toHaveText(["Regular", "Foil", "Etched"]);
  await expect(count(cardA, "Regular")).toHaveValue("3");
  await expect(count(cardA, "Foil")).toHaveValue("2");
  await expect(count(cardA, "Etched")).toHaveValue("0");
  await expect(count(cardB, "Regular")).toHaveValue("5");
  await expect(sheet).not.toContainText("Saved quantities across all boards");
  await expect(sheet).not.toContainText("In this deck");
  await expect(sheet).not.toContainText("unassigned printing or finish");
  await testInfo.attach("saved-counts", {
    body: JSON.stringify({ a: 3, b: 5, foil: 2, unassigned: 10, revision: document.version.revision }),
    contentType: "application/json",
  });
  await page.screenshot({ path: testInfo.outputPath("printing-counts.png") });
  const filter = sheet.getByRole("searchbox", { name: "Filter sets and printings" });
  await expect(filter).toBeFocused();
  await filter.fill("foil");
  await expect(count(cardA, "Regular")).toHaveValue("3");
  await expect(count(cardA, "Foil")).toHaveValue("2");
  await expect(cardA.locator(".deck-printing-sheet-finish strong")).toHaveText(["Regular", "Foil"]);
  await filter.fill("not-a-set");
  await expect(sheet).toContainText("No eligible printings match this filter.");
  await filter.fill("ja");
  await expect(cardB).toHaveCount(0);
  await expect(count(cardA, "Regular")).toHaveValue("3");
  await filter.fill("");
  await page.keyboard.press("Escape");
  await expect(sheet).toBeHidden();
  await expect(deckRow(page, entry.entryId)).toBeFocused();
  await page.goto(url);
  const view = page.locator("dialog.card-view");
  await view.getByRole("button", { name: `Increase ${name} quantity` }).click();
  await expect(view.getByLabel("Quantity 2", { exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(view).toBeHidden();
  await openSheet(page, entry.entryId);
  await expect(count(cardA, "Regular")).toHaveValue("4");
  await page.keyboard.press("Escape");
  await waitSaved(page);
  await page.reload();
  await page.goto(`/#decks/${document.deckId}`);
  await openEditableList(page, { autoSave: false });
  await openSheet(page, entry.entryId);
  await expect(count(cardA, "Regular")).toHaveValue("4");

  // Add an unused finish by keyboard without replacing the original printing.
  const etched = cardA.getByRole("button", { name: /Increase Etched/ });
  await etched.focus();
  await page.keyboard.press("Enter");
  await expect(count(cardA, "Etched")).toHaveValue("1");
  await expect(count(cardA, "Regular")).toHaveValue("4");
  const read = async () => {
    await waitSaved(page);
    return (await (await page.request.get(`/api/decks/${document.deckId}`)).json()).document as DeckDocument;
  };
  const beforeDraft = await read();
  await cardB.getByRole("button", { name: /Increase Regular/ }).click();
  await count(cardB, "Regular").fill("7");
  await count(cardB, "Regular").press("Enter");
  await expect(count(cardB, "Regular")).toHaveValue("7");
  await count(cardB, "Regular").fill("");
  await count(cardB, "Regular").press("Enter");
  await expect(sheet.getByRole("alert")).toHaveText("Enter a whole number from 0 to 10,000.");
  await count(cardB, "Regular").fill("7");
  await count(cardB, "Regular").press("Enter");
  expect((await read()).version.revision).toBe(beforeDraft.version.revision);
  await sheet.getByRole("button", { name: "Close printing choices" }).click();
  let current = await read();
  expect(current.version.revision).toBe(beforeDraft.version.revision + 1);
  await openSheet(page, entry.entryId);

  // Another editor advances the head; reject the stale chooser write and load its counts.
  const other = structuredClone(current);
  const otherPrinting = other.version.entries.find(
    (item) =>
      item.printing.state === "printing" && item.printing.printingId === printingB && item.board === "mainboard",
  )!;
  otherPrinting.quantity += 2;
  const concurrent = await page.request.post(`/api/decks/${document.deckId}/versions`, {
    headers,
    data: { document: other, expectedActiveVersionId: current.version.versionId },
  });
  expect(concurrent.ok()).toBe(true);
  await cardA.getByRole("button", { name: /Increase Foil/ }).click();
  await sheet.getByRole("button", { name: "Close printing choices" }).click();
  await page.keyboard.press("Control+S"); // no Save timer in this spec
  // The stale write is refused and the edit is kept for Retry/Discard; discarding loads the other editor's counts.
  await expect(page.locator('[data-save-state="failed"]')).toBeVisible();
  await page.locator(".deck-save-failure").getByRole("button", { name: "Discard" }).click();
  await waitSaved(page);
  // The page scrolls smoothly here, and a scroll closes an open right-click menu.
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto(`/#decks/${document.deckId}`);
  await openEditableList(page);
  const reopened = await openSheet(page, entry.entryId);
  await expect(count(reopened.locator(`[data-printing-id="${printingB}"]`), "Regular")).toHaveValue("9");
  expect((await read()).version.versionId).toBe((await concurrent.json()).document.version.versionId);
  const original = await (
    await page.request.get(`/api/decks/${document.deckId}/versions/${document.version.versionId}`)
  ).json();
  expect(original.document.version.entries).toEqual(document.version.entries);
});

test("Walkthrough successive edits retain the current catalog review after a delayed save", async ({
  page,
}, testInfo) => {
  const { document } = await seedDeck(page, `Review token ${testInfo.project.name} ${Date.now()}`);
  const entry = document.version.entries[0]!;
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
  const submitted: number[] = [];
  await page.route(`**/api/decks/${document.deckId}**`, async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (request.method() === "POST" && path.endsWith("/versions")) {
      const payload = request.postDataJSON();
      submitted.push(Number(payload.expectedCatalogReview?.referenceEpoch ?? -1));
      if (payload.expectedCatalogReview?.referenceEpoch !== review.referenceEpoch) {
        return route.fulfill({
          status: 409,
          json: { error: "Catalog or user state changed after preview; review again" },
        });
      }
      // Keep the request pending while the controls accept the next click.
      await new Promise((resolve) => setTimeout(resolve, 600));
      const response = await route.fetch();
      if (response.ok()) review.referenceEpoch = String(Number(review.referenceEpoch) + 1);
      return route.fulfill({ response, json: { ...(await response.json()), catalogReview: { ...review } } });
    }
    if (request.method() === "GET" && path === `/api/decks/${document.deckId}`) {
      const response = await route.fetch();
      return route.fulfill({ response, json: { ...(await response.json()), catalogReview: { ...review } } });
    }
    return route.continue();
  });
  await page.goto(`/#decks/${document.deckId}`);
  await openEditableList(page);
  const sheet = await openSheet(page, entry.entryId);
  const add = sheet.locator(`[data-printing-id="${printingB}"]`).getByRole("button", { name: /Increase Regular/ });
  // #1373: quantity clicks are a draft; closing the box saves the net change in one revision.
  await add.click();
  await add.click();
  expect(submitted).toEqual([]);
  await page.getByRole("button", { name: "Close printing choices" }).click();
  await expect(sheet).toHaveCount(0);
  // The first save is still pending (600 ms); the next edit must carry the current review.
  await page.goto(`/#decks/${document.deckId}/printing/${printingA}?entry=${entry.entryId}`);
  const view = page.locator("dialog.card-view");
  const increase = view.getByRole("button", { name: `Increase ${name} quantity` });
  await increase.click();
  await expect(increase).toBeEnabled();
  await expect(view.locator(".card-view-status")).toContainText(`${name} quantity updated.`);
  await waitSaved(page);
  expect(submitted).toEqual([1, 2]);
  await page.reload();
  await page.goto(`/#decks/${document.deckId}`);
  await openEditableList(page);
  await openSheet(page, entry.entryId);
  const cardB = sheet.locator(`[data-printing-id="${printingB}"]`);
  await expect(cardB.getByRole("textbox", { name: /Regular .* quantity/ })).toHaveValue("7");
});

test("Walkthrough header hit areas preserve tab state, history and deliberate home navigation @mobile", async ({
  page,
}, testInfo) => {
  await page.goto("/#decks");
  await page.getByRole("searchbox", { name: "Search", exact: true }).fill("retained walkthrough filter");
  let documents = 0;
  page.on("request", (request) => {
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) documents += 1;
  });
  const cards = page.getByRole("navigation").getByRole("link", { name: "Cards", exact: true });
  const brand = page.getByRole("link", { name: "The Infinite Archive home" });
  await cards.click();
  await expect(page).toHaveURL(/#cards$/);
  await page.goBack();
  await expect(page.getByRole("searchbox", { name: "Search", exact: true })).toHaveValue("retained walkthrough filter");
  for (const viewport of [
    { width: 1920, height: 1080 },
    { width: 1366, height: 768 },
    { width: 390, height: 844 },
  ]) {
    await page.setViewportSize(viewport);
    const bounds = await cards.boundingBox();
    const brandBox = await brand.boundingBox();
    expect(bounds).not.toBeNull();
    expect(brandBox!.x + brandBox!.width).toBeLessThan(bounds!.x - 3);
    const hit = await page.evaluate(
      ({ x, y }) => document.elementFromPoint(x, y)?.closest("a")?.getAttribute("href") ?? null,
      { x: bounds!.x - 3, y: bounds!.y + bounds!.height / 2 },
    );
    expect(hit).toBeNull();
    await page.mouse.click(bounds!.x - 3, bounds!.y + bounds!.height / 2);
    await expect(page).toHaveURL(/#decks$/);
    // Top padding inside the Cards link is intentionally clickable.
    await page.mouse.click(bounds!.x + bounds!.width / 2, bounds!.y + 5);
    await expect(page).toHaveURL(/#cards$/);
    await page.goBack();
    await expect(page).toHaveURL(/#decks$/);
    await expect(page.getByRole("searchbox", { name: "Search", exact: true })).toHaveValue(
      "retained walkthrough filter",
    );
    await page.goForward();
    await expect(page).toHaveURL(/#cards$/);
    await page.getByRole("navigation").getByRole("link", { name: "Decks", exact: true }).click();
    await testInfo.attach(`header-${viewport.width}`, {
      body: JSON.stringify({ bounds, brandBox, hit, documents }),
      contentType: "application/json",
    });
  }
  await cards.focus();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/#cards$/);
  expect(documents).toBe(0);
  await brand.focus();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/$/);
  expect(documents).toBe(1);
});

test("Walkthrough chooser handles loading, unavailable options and sourced single finishes @mobile", async ({
  page,
}, testInfo) => {
  const { document } = await seedDeck(page, `Walkthrough states ${testInfo.project.name} ${Date.now()}`);
  const entry = document.version.entries.find(
    (item) =>
      item.board === "mainboard" &&
      item.printing.state === "printing" &&
      item.printing.finish.state === "exact" &&
      item.printing.finish.value === "foil",
  )!;
  // No non-loopback resources are needed for facts or navigation.
  await page.route("**/*", (route) => {
    const host = new URL(route.request().url()).hostname;
    return host === "127.0.0.1" || host === "localhost" ? route.continue() : route.abort();
  });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let mode: "loading" | "error" | "single-finish" = "loading";
  await page.route(/\/api\/cards\/(?:printing-picker\?|printings\?.*scope=oracle\b)/, async (route) => {
    const initial = new URL(route.request().url()).pathname.endsWith("/printing-picker");
    if (initial && mode === "loading") await gate;
    if (initial && mode === "error")
      return route.fulfill({ status: 503, json: { error: "Offline fixture options unavailable" } });
    const response = await route.fetch();
    const body = await response.json();
    // Authored response with one sourced supported finish per exact language printing.
    body.variants = body.variants.filter((variant: { printingId: string; finish: string }) =>
      variant.printingId === printingA ? variant.finish === "foil" : variant.finish === "nonfoil",
    );
    await route.fulfill({ response, json: body });
  });
  await page.goto(`/#decks/${document.deckId}`);
  await openEditableList(page);
  const sheet = await openPrintingDialog(page, entry.entryId);
  await expect(sheet.getByRole("status")).toHaveText("Loading local printings…");
  await expect(sheet.locator(".deck-printing-sheet-card")).toHaveCount(0);
  mode = "error";
  release();
  await expect(sheet.getByRole("status")).toContainText(
    "Could not load printings: Offline fixture options unavailable",
  );
  await expect(sheet.locator(".deck-printing-sheet-card")).toHaveCount(0);
  mode = "single-finish";
  await sheet.getByRole("button", { name: "Retry", exact: true }).click();
  const cardA = sheet.locator(`[data-printing-id="${printingA}"]`);
  await expect(cardA.locator(".deck-printing-sheet-finish strong")).toHaveText(["Foil"]);
  await expect(cardA.locator(".deck-printing-count")).toHaveValue("2");
  await expect(sheet.locator(`[data-printing-id="${printingB}"] .deck-printing-sheet-finish strong`)).toHaveText([
    "Regular",
  ]);
  await cardA.getByRole("button", { name: /Decrease Foil/ }).focus();
  await page.keyboard.press("Tab");
  await expect(cardA.getByRole("textbox", { name: /Foil .* quantity/ })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(cardA.getByRole("button", { name: /Increase Foil/ })).toBeFocused();
  await page.screenshot({ path: testInfo.outputPath("foil-only.png") });
  const size = await sheet.evaluate((element) => ({ scroll: element.scrollWidth, client: element.clientWidth }));
  expect(size.scroll).toBeLessThanOrEqual(size.client);
  await page.keyboard.press("Escape");
  await expect(deckRow(page, entry.entryId)).toBeFocused();
});

test("Expanded printing sheet reveals another batch and saves an added quantity without finish buttons @mobile", async ({
  page,
}, testInfo) => {
  await page.route(`**/api/cards/printings?printingId=${printingB}&*`, async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    for (const variant of body.variants) {
      variant.images = [
        {
          faceIndex: -1,
          status: "highres_scan",
          normalUri: { state: "known", value: "https://fixture.invalid/printing-b.svg" },
          smallUri: { state: "unknown", reason: "fixture" },
          provider: "fixture",
        },
      ];
    }
    await route.fulfill({ response, json: body });
  });
  await page.route(`**/api/images/${printingB}/**`, (route) =>
    route.fulfill({
      contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="420"><rect width="300" height="420" fill="#244236"/></svg>',
    }),
  );
  const { document } = await seedDeck(page, `Expanded printing ${testInfo.project.name} ${Date.now()}`);
  // The broader Oracle read only runs when other languages are on; this test exercises that retry.
  await page.addInitScript(() => window.localStorage.setItem("mtg-tool.printing-languages.v1", "on"));
  const entry = document.version.entries.find(
    (item) =>
      item.board === "mainboard" &&
      item.printing.state === "printing" &&
      item.printing.finish.state === "exact" &&
      item.printing.finish.value === "foil",
  )!;
  await page.route("**/api/cards/printing-picker?*", async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    const option = body.variants.find((variant: { printingId: string }) => variant.printingId === printingB);
    body.variants.push(
      ...Array.from({ length: 64 }, (_, index) => ({
        ...option,
        printingId: randomUUID(),
        collectorNumber: `Extra-${index}`,
        comparisonPrice: { state: "known", amount: "67.45" },
      })),
    );
    await route.fulfill({ response, json: body });
  });
  let laterRequests = 0;
  await page.route(/\/api\/cards\/printings\?.*scope=oracle\b/, async (route) => {
    laterRequests += 1;
    if (laterRequests === 1)
      return route.fulfill({ status: 503, json: { error: "Later fixture options unavailable" } });
    const response = await route.fetch();
    const body = await response.json();
    body.variants.push({
      ...body.variants[0],
      printingId: randomUUID(),
      collectorNumber: "Later",
      language: "de",
    });
    await route.fulfill({ response, json: body });
  });
  await page.goto(`/#decks/${document.deckId}`);
  await openEditableList(page);
  const sheet = await openPrintingDialog(page, entry.entryId);
  const list = sheet.locator(".deck-printing-sheet-list");
  const cards = sheet.locator(".deck-printing-sheet-card");
  await expect(cards).toHaveCount(60);
  await expect(sheet).toContainText("$67.45");
  const dimensions = await list.evaluate((element) => ({
    content: element.scrollWidth,
    available: element.clientWidth,
  }));
  expect(dimensions.content).toBeLessThanOrEqual(dimensions.available);
  await list.evaluate((element) => {
    element.scrollTop = element.scrollHeight - element.clientHeight * 1.5;
  });
  await expect(cards).toHaveCount(66);
  await list.evaluate((element) => {
    element.scrollTop = element.scrollHeight - element.clientHeight * 1.5;
  });
  const retry = sheet.getByRole("button", { name: "Retry", exact: true });
  await expect(retry).toBeVisible();
  await expect(cards).toHaveCount(66);
  await retry.click();
  await expect(cards).toHaveCount(67);
  await expect(retry).toHaveCount(0);
  await expect(sheet.locator(".deck-printing-sheet-sentinel")).toHaveCount(0);

  const tileB = sheet.locator(`[data-printing-id="${printingB}"]`);
  await expect(tileB.locator(".deck-printing-sheet-finish strong")).toHaveText(["Regular"]);
  await expect(sheet.getByRole("button", { name: /^(Regular|Foil|Etched|Use .*|.* · Current)$/ })).toHaveCount(0);
  await tileB.getByRole("button", { name: /Increase Regular .* quantity/ }).click();
  await expect(tileB.getByRole("textbox", { name: /Regular .* quantity/ })).toHaveValue("6");
  await sheet.getByRole("button", { name: "Close printing choices" }).click();
  await waitSaved(page);
  const saved = (await (await page.request.get(`/api/decks/${document.deckId}`)).json()).document as DeckDocument;
  expect(saved.version.entries.find((item) => item.entryId === entry.entryId)).toMatchObject({
    quantity: entry.quantity,
    board: entry.board,
    printing: { state: "printing", printingId: printingA, finish: { state: "exact", value: "foil" } },
  });
  expect(
    saved.version.entries.some(
      (item) =>
        item.name === name &&
        item.printing.state === "printing" &&
        item.printing.printingId === printingB &&
        item.printing.finish.state === "exact" &&
        item.printing.finish.value === "nonfoil",
    ),
  ).toBe(true);
});
