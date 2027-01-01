import { randomUUID } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { closeSearchOptions, openSearchOptions } from "./build-search-helpers.js";
import { seedDeck, seedDeckEntries } from "./build-seed.js";
import {
  activateQuantity,
  clickBuildSave,
  openDeckAction,
  openEditableList,
  saveBuildDraft,
} from "./deck-actions-helpers.js";

const commandFixture = {
  zone: { oracleId: "40000000-0000-4000-8000-000000000023", printingId: "30000000-0000-4000-8000-000000000023" },
  permission: { oracleId: "40000000-0000-4000-8000-000000000021", printingId: "30000000-0000-4000-8000-000000000021" },
  legend: { oracleId: "40000000-0000-4000-8000-000000000020", printingId: "30000000-0000-4000-8000-000000000020" },
  partner: { oracleId: "40000000-0000-4000-8000-000000000022", printingId: "30000000-0000-4000-8000-000000000022" },
} as const;

const toggle = (page: Page) => page.getByRole("button", { name: "Build mode", exact: true });
const views = (page: Page) => page.getByRole("combobox", { name: "View", exact: true });
const stackCard = (page: Page) => page.getByRole("button", { name: "View Fixture Art 01 card details, quantity 2" });
const board = (page: Page, name: string) => page.getByRole("region", { name, exact: true });

async function savedVersion(page: Page, deckId: string) {
  return (await (await page.request.get(`/api/decks/${deckId}`)).json()).document.version;
}

test("build-mode stays in place; the plain deck view edits the open deck and keeps Build-only features out", async ({
  page,
}, testInfo) => {
  const { deckId } = await seedDeck(page, `Plain Builder ${testInfo.project.name}`);
  await page.goto(`/#decks/${deckId}`);
  await expect(
    board(page, "Mainboard").getByRole("button", { name: "View Fixture Art 01 card details" }).first(),
  ).toBeVisible();
  await expect(toggle(page)).toHaveAttribute("aria-pressed", "false");
  const offBackground = await toggle(page).evaluate((button) => getComputedStyle(button).backgroundColor);
  await expect(page.getByRole("searchbox", { name: "Search cards", exact: true })).toBeVisible();
  await expect(page.getByRole("searchbox", { name: "Search cards to add" })).toBeVisible();
  await expect(board(page, "Mainboard").getByRole("img", { name: "Quantity 2", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Increase Fixture Art 01 quantity" })).toBeEnabled();
  await expect(page.getByRole("button", { name: "Decrease Fixture Art 01 quantity" })).toBeEnabled();
  await expect(page.getByRole("button", { name: "Choose commander" })).toBeEnabled();
  // Build-only features stay out of the plain view.
  await expect(page.locator(".build-workspace, .build-select-box")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Edit deck name" })).toBeEnabled();
  await expect(await openDeckAction(page, "Import")).toBeDisabled();
  await expect(await openDeckAction(page, "Export")).toBeEnabled();
  await expect(await openDeckAction(page, "Delete")).toBeEnabled();
  await (await openDeckAction(page, "Export")).click();
  const exportDialog = page.getByRole("dialog", { name: "Export" });
  await exportDialog.getByRole("button", { name: "Close", exact: true }).focus();
  await page.keyboard.press("Control+Shift+Comma");
  await expect(page.locator(".deck-build-toggle")).toHaveAttribute("aria-pressed", "false");
  await page.keyboard.press("Escape");
  await expect(exportDialog).toBeHidden();
  await board(page, "Mainboard").locator(".deck-entry-row").click({ button: "right" });
  const cardMenu = page.getByRole("menu", { name: "Fixture Art 01 actions" });
  await expect(cardMenu.getByRole("menuitem")).toHaveText(["Change printing…", "Move to…", "Remove card"]);
  await page.keyboard.press("Escape");
  const before = await savedVersion(page, deckId);
  await page.keyboard.press("Control+z");
  expect(await savedVersion(page, deckId)).toEqual(before);

  await page.waitForLoadState("networkidle");
  const url = page.url();
  const owner = await page.locator(".deck-content").elementHandle();
  const requests: string[] = [];
  // Build mode can fetch its own panels and the exact card's image when switching views.
  const buildFetch =
    /\/checks$|\/api\/cards\/deck-tokens$|\/mana$|\/mana-pips$|\/draw-consistency$|\/bracket$|\/table-fit$|\/collection\/named\/destinations$|^\/api\/images\/30000000-0000-4000-8000-000000000001\/-1\/(normal|small)$/;
  page.on("request", (request) => requests.push(new URL(request.url()).pathname));

  expect(
    await toggle(page).evaluate((button) => {
      (button as HTMLButtonElement).click();
      return new Promise<boolean>((resolve) =>
        requestAnimationFrame(() =>
          resolve(Boolean(document.querySelector(".build-workspace")?.getClientRects().length)),
        ),
      );
    }),
  ).toBe(true);
  await expect(toggle(page)).toHaveAttribute("aria-pressed", "true");
  await expect(toggle(page)).toHaveText("Build mode");
  await expect(toggle(page).locator("kbd")).toHaveCount(0);
  expect(await toggle(page).evaluate((button) => getComputedStyle(button).backgroundColor)).not.toBe(offBackground);
  await expect(toggle(page)).toHaveCSS("background-color", "rgb(211, 169, 81)");
  await expect(page.getByRole("searchbox", { name: "Search cards to add" })).toBeVisible();
  expect(await owner!.evaluate((node) => node.isConnected)).toBe(true);
  expect(page.url()).toBe(url);
  expect(requests.filter((path) => !buildFetch.test(path))).toEqual([]);

  const search = page.getByRole("searchbox", { name: "Search cards to add" });
  await search.focus();
  await page.keyboard.press("Control+Shift+Comma");
  await expect(toggle(page)).toHaveAttribute("aria-pressed", "true");
  await stackCard(page).focus();
  for (const state of [{ isComposing: true }, { repeat: true }]) {
    await stackCard(page).dispatchEvent("keydown", { code: "Comma", ctrlKey: true, shiftKey: true, ...state });
    await expect(toggle(page)).toHaveAttribute("aria-pressed", "true");
  }
  await page.keyboard.press("Control+Shift+Comma");
  await expect(toggle(page)).toBeFocused();
  await expect(toggle(page)).toHaveAttribute("aria-pressed", "false");
  await page.evaluate(() => new Promise(requestAnimationFrame));
  expect(await page.getByRole("searchbox", { name: "Search cards", exact: true }).isVisible()).toBe(true);
  await expect(page.locator(".build-workspace")).toHaveCount(0);
  expect(await owner!.evaluate((node) => node.isConnected)).toBe(true);
  expect(page.url()).toBe(url);
  expect(requests.filter((path) => !buildFetch.test(path))).toEqual([]);
  await page.keyboard.press("Control+Shift+Comma");
  await expect(page.locator(".build-workspace")).toBeVisible();
});

test("the back arrow goes to All decks with Build mode on or off", async ({ page }, testInfo) => {
  const title = `Builder back ${testInfo.project.name}`;
  const { deckId } = await seedDeck(page, title);
  const back = page.getByRole("button", { name: "Back to decks", exact: true });
  for (const build of [true, false]) {
    await page.goto(`/#decks/${deckId}`);
    if (build) await toggle(page).click();
    await expect(toggle(page)).toHaveAttribute("aria-pressed", String(build));
    await back.click();
    await expect(page.locator(".deck-library")).toBeVisible();
    expect(page.url()).not.toContain(deckId);
  }
});

test("every Build view offers Role grouping and remembers it for the session", async ({ page }, testInfo) => {
  const { deckId, entryId } = await seedDeck(page, `Build roles ${testInfo.project.name}`);
  await page.addInitScript(() => localStorage.setItem("mtg-tool.build-tutorial.v1", "done"));
  await page.route(`**/api/decks/${deckId}/versions/*/facts`, async (route) => {
    const response = await route.fetch();
    const json = await response.json();
    json.facts.find((fact: { entryId: string }) => fact.entryId === entryId).role = "ramp";
    await route.fulfill({ response, json });
  });
  await page.goto(`/#decks/${deckId}`);
  await toggle(page).click();
  const group = page.getByRole("combobox", { name: "Group by", exact: true });
  await expect(group).toHaveValue("type");
  await expect(group.locator("option")).toHaveText(["Type", "Role"]);
  await group.selectOption("role");
  await expect(page.getByRole("heading", { name: "Ramp", exact: true })).toBeVisible();
  await toggle(page).click();
  await toggle(page).click();
  await expect(group).toHaveValue("role");
  await expect(stackCard(page)).toBeVisible();
  for (const view of ["list", "columns"] as const) {
    await views(page).selectOption(view);
    await expect(group.locator("option")).toHaveText(["None", "Role"]);
    await group.selectOption("role");
    await expect(page.getByRole("heading", { name: "Ramp", exact: true })).toBeVisible();
    await group.selectOption({ label: "None" });
    await expect(page.getByRole("heading", { name: "Ramp", exact: true })).toHaveCount(0);
  }
});

test("the plain deck view edits quantity, board and commander and saves each as a new revision", async ({
  page,
}, testInfo) => {
  const { deckId, entryId } = await seedDeck(page, `Plain edits ${testInfo.project.name}`);
  await page.goto(`/#decks/${deckId}`);
  await activateQuantity(board(page, "Mainboard").getByRole("button", { name: "Increase Fixture Art 01 quantity" }));
  await expect.poll(async () => (await savedVersion(page, deckId)).entries[0].quantity).toBe(3);
  await activateQuantity(board(page, "Mainboard").getByRole("button", { name: "Decrease Fixture Art 01 quantity" }));
  await expect.poll(async () => (await savedVersion(page, deckId)).entries[0].quantity).toBe(2);
  await board(page, "Mainboard").locator(`[data-entry-id="${entryId}"]`).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Move to…" }).click();
  await page.getByRole("menu", { name: "Move to", exact: true }).getByRole("menuitem", { name: "Sideboard" }).click();
  await expect.poll(async () => (await savedVersion(page, deckId)).entries[0].board).toBe("sideboard");
  await board(page, "Sideboard").locator(`[data-entry-id="${entryId}"]`).press("Shift+F10");
  await page.getByRole("menuitem", { name: "Remove card" }).click();
  await expect.poll(async () => (await savedVersion(page, deckId)).entries).toEqual([]);
  await page.getByRole("button", { name: "Choose commander" }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
});

test("Build row menu moves every eligible card to commander and never replaces from the command zone @mobile", async ({
  page,
}, testInfo) => {
  const { deckId } = await seedDeckEntries(
    page,
    `Build commander ${testInfo.project.name} ${Date.now().toString(36)}`,
    [
      { name: "Zone Test", quantity: 1, board: "commander", ...commandFixture.zone },
      { name: "Permission Test", quantity: 1, board: "commander", ...commandFixture.permission },
      { name: "Legend Test", quantity: 1, board: "mainboard", ...commandFixture.legend },
      { name: "Permission Test", quantity: 1, board: "mainboard", ...commandFixture.permission },
      { name: "Partner Test", quantity: 1, board: "mainboard", ...commandFixture.partner },
      {
        name: "Fixture Art 01",
        quantity: 1,
        board: "mainboard",
        oracleId: "40000000-0000-4000-8000-000000000001",
        printingId: "30000000-0000-4000-8000-000000000001",
      },
    ],
  );
  await page.goto(`/#decks/${deckId}`);
  await openEditableList(page);
  await expect(board(page, "Mainboard").locator(".deck-entry-row").first()).toBeVisible();

  const row = (section: "Mainboard" | "Commander", name: string) =>
    page.locator(`section[aria-label="${section}"] .deck-entry-row`).filter({ hasText: name });
  const openMenu = async (target: ReturnType<typeof row>, name: string) => {
    await target.click({ button: "right" });
    const menu = page.getByRole("menu", { name: `${name} actions` });
    await expect(menu).toBeVisible();
    return menu;
  };

  for (const name of ["Legend Test", "Permission Test", "Partner Test"]) {
    const menu = await openMenu(row("Mainboard", name), name);
    await expect(menu.getByRole("menuitem", { name: "Move to commander", exact: true })).toBeVisible();
    await menu.getByRole("menuitem", { name: "Move to…" }).click();
    await expect(menu.getByRole("menuitem", { name: "Commander", exact: true })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
  }

  const plain = await openMenu(row("Mainboard", "Fixture Art 01"), "Fixture Art 01");
  await expect(plain.getByRole("menuitem", { name: "Move to commander", exact: true })).toHaveCount(0);
  await expect(plain.getByRole("menuitem", { name: "Replace as Commander", exact: true })).toHaveCount(0);
  await page.keyboard.press("Escape");

  const inZone = await openMenu(row("Commander", "Permission Test"), "Permission Test");
  await expect(inZone.getByRole("menuitem", { name: "Replace as Commander", exact: true })).toHaveCount(0);
  await expect(inZone.getByRole("menuitem", { name: "Move to commander", exact: true })).toHaveCount(0);
  await page.keyboard.press("Escape");

  const partner = await openMenu(row("Mainboard", "Partner Test"), "Partner Test");
  await partner.getByRole("menuitem", { name: "Move to commander", exact: true }).click();
  await expect(
    page.locator('section[aria-label="Commander"] .deck-entry-row').filter({ hasText: "Partner Test" }),
  ).toHaveCount(1);
  await expect(page.locator(".deck-save-state")).toHaveText("All changes saved", { timeout: 10000 });
});

test("the plain deck view adds a card to the mainboard from its pinned search", async ({ page }, testInfo) => {
  const { deckId } = await seedDeck(page, `Plain add ${testInfo.project.name}`);
  await page.goto(`/#decks/${deckId}`);
  await page.getByRole("searchbox", { name: "Search cards to add" }).fill("Fixture Art 02");
  const result = page
    .getByRole("group", { name: "Card search results" })
    .getByRole("button", { name: "Fixture Art 02", exact: true });
  await expect(result).toBeVisible({ timeout: 20_000 });
  await result.click();
  await expect
    .poll(async () => (await savedVersion(page, deckId)).entries.map((entry: { name: string }) => entry.name))
    .toContain("Fixture Art 02");
  const added = (await savedVersion(page, deckId)).entries.find(
    (entry: { name: string }) => entry.name === "Fixture Art 02",
  );
  expect([added.board, added.quantity]).toEqual(["mainboard", 1]);
});

test("an earlier revision is read-only in the plain deck view", async ({ page }, testInfo) => {
  const { deckId } = await seedDeck(page, `Plain old ${testInfo.project.name}`);
  await page.goto(`/#decks/${deckId}`);
  const earlier = (await savedVersion(page, deckId)).versionId;
  await activateQuantity(board(page, "Mainboard").getByRole("button", { name: "Increase Fixture Art 01 quantity" }));
  await expect.poll(async () => (await savedVersion(page, deckId)).entries[0].quantity).toBe(3);
  await page.getByText("Version history", { exact: true }).click();
  await page.getByLabel("Choose a saved deck state").selectOption(earlier);
  await expect(page.getByRole("searchbox", { name: "Search cards to add" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /Increase .* quantity|Decrease .* quantity/ })).toHaveCount(0);
  await expect(board(page, "Mainboard").getByRole("img", { name: "Quantity 2", exact: true })).toBeVisible();
  await board(page, "Mainboard").locator(".deck-entry-row").click({ button: "right" });
  await expect(page.getByRole("menu")).toHaveCount(0);
});

test("card art cannot start a native file drag or show the import overlay @mobile", async ({ page }, testInfo) => {
  const image = await page.request.get("/test-assets/card.svg");
  await page.route("**/api/images/**", (route) => route.fulfill({ response: image }));
  const { deckId } = await seedDeck(page, `Art drag ${testInfo.project.name}`);
  await page.goto(`/#decks/${deckId}`);

  const art = page.locator(".deck-entry-thumbnail img").first();
  await expect(art).toBeVisible();
  await expect(art).toHaveAttribute("draggable", "false");
  expect(await art.evaluate((img) => getComputedStyle(img).getPropertyValue("-webkit-user-drag"))).toBe("none");

  // Chromium gives a native image drag both a file and the image URI.
  const transfer = await page.evaluateHandle(() => {
    const data = new DataTransfer();
    data.items.add(new File(["image"], "card.svg", { type: "image/svg+xml" }));
    data.setData("text/uri-list", "http://127.0.0.1:4311/test-assets/card.svg");
    return data;
  });
  await art.dispatchEvent("dragstart", { dataTransfer: transfer });
  await page.locator(".topbar").dispatchEvent("dragover", { dataTransfer: transfer });
  await expect(page.locator(".deck-file-global-drop")).toHaveCount(0);

  await toggle(page).click();
  const buildArt = page.locator(".build-workspace .card-stack-face").first();
  await expect(buildArt).toBeVisible();
  await expect(buildArt).toHaveAttribute("draggable", "false");
  expect(await buildArt.evaluate((img) => getComputedStyle(img).getPropertyValue("-webkit-user-drag"))).toBe("none");
});

test("build-mode exposes no draggable card and a pointer drag moves nothing @mobile", async ({ page }, testInfo) => {
  const { deckId, entryId } = await seedDeck(page, `No drag ${testInfo.project.name}`);
  await page.goto(`/#decks/${deckId}`);
  await toggle(page).click();
  const before = await savedVersion(page, deckId);
  await expect(page.locator(".build-page [draggable='true']")).toHaveCount(0);

  // Search results are Build controls too: adding stays a click.
  const search = page.getByRole("searchbox", { name: "Search cards to add" });
  await search.fill("Fixture Art 02");
  const result = page.getByRole("group", { name: "Card search results" }).getByRole("button").filter({
    hasText: "Fixture Art 02",
  });
  await expect(result).toBeVisible({ timeout: 20_000 });
  await expect(page.locator(".build-page [draggable='true']")).toHaveCount(0);
  await search.clear();

  // A pointer drag from the mainboard card onto the Commander slot leaves it on the mainboard.
  const source = stackCard(page);
  const commander = page.getByRole("region", { name: "Commander", exact: true });
  const from = (await source.boundingBox())!;
  const to = (await commander.boundingBox())!;
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 12 });
  await page.mouse.up();

  await expect(commander).toContainText("Commander 0");
  await expect(board(page, "Mainboard").locator(`[data-entry-id="${entryId}"]`)).toBeVisible();
  expect(await savedVersion(page, deckId)).toEqual(before);
  await expect(page.locator(".deck-file-global-drop")).toHaveCount(0);
});

test("build-mode moves the same entry by menu and preserves the saved revision on error", async ({
  page,
}, testInfo) => {
  const { deckId, entryId } = await seedDeck(page, `Builder moves ${testInfo.project.name}`);
  await page.goto(`/#decks/${deckId}`);
  await toggle(page).click();
  await expect(board(page, "Mainboard").getByRole("heading", { level: 3, name: "Creature" })).toBeVisible();
  const before = await savedVersion(page, deckId);
  await stackCard(page).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Move to…" }).click();
  await page.getByRole("menu", { name: "Move to", exact: true }).getByRole("menuitem", { name: "Sideboard" }).click();
  // Build mode keeps the move as an unsaved draft until Save.
  expect((await savedVersion(page, deckId)).revision).toBe(before.revision);
  await saveBuildDraft(page);
  await expect.poll(async () => (await savedVersion(page, deckId)).revision).toBe(before.revision + 1);
  expect((await savedVersion(page, deckId)).entries).toEqual([{ ...before.entries[0], board: "sideboard" }]);

  await page.reload();
  await expect(board(page, "Sideboard").locator(`[data-entry-id="${entryId}"]`)).toBeVisible();
  await toggle(page).click();
  await board(page, "Sideboard")
    .locator(`[data-entry-id="${entryId}"]`)
    .getByRole("button", { name: /View Fixture Art 01 card details, quantity/ })
    .click({ button: "right" });
  await page.getByRole("menuitem", { name: "Move to…" }).click();
  await page
    .getByRole("menu", { name: "Move to", exact: true })
    .getByRole("menuitem", { name: "Automatic category" })
    .click();
  await expect(page.locator(".deck-file-global-drop")).toHaveCount(0);
  await saveBuildDraft(page);
  await expect.poll(async () => (await savedVersion(page, deckId)).revision).toBe(before.revision + 2);
  const after = await savedVersion(page, deckId);
  expect(after.entries).toEqual(before.entries);

  await page.route(`**/api/decks/${deckId}/versions`, (route) =>
    route.request().method() === "POST"
      ? route.fulfill({ status: 500, json: { error: "Fixture save failure" } })
      : route.continue(),
  );
  await stackCard(page).click({ button: "right" });
  await page.getByRole("menuitem", { name: "+ Quantity", exact: true }).click();
  await clickBuildSave(page);
  const error = page.locator(".deck-save-failure");
  await expect(error).toContainText("Fixture save failure");
  await expect(error.getByRole("button", { name: "Retry" })).toBeVisible();
  expect(await savedVersion(page, deckId)).toEqual(after);
});

test("build-mode opens from the library, supports accessible views, and locks saved history @mobile", async ({
  page,
}, testInfo) => {
  const title = `Open with Builder ${testInfo.project.name} ${randomUUID()}`;
  const { deckId, originalVersionId } = await seedDeck(page, title);
  await page.goto("/#decks");
  const libraryTrigger = page.getByRole("button", { name: `${title} options` });
  // The shared menu closes on scroll; settle Playwright's smooth auto-scroll before opening it.
  await page.evaluate(() => {
    document.documentElement.style.scrollBehavior = "auto";
  });
  await libraryTrigger.scrollIntoViewIfNeeded();
  await page.waitForTimeout(50);
  await page.evaluate(() => {
    document.documentElement.style.scrollBehavior = "";
  });
  await libraryTrigger.click();
  await page.getByRole("menuitem", { name: "Open with Builder" }).click();
  await expect(page.locator(".build-workspace")).toBeVisible();
  await expect(toggle(page)).toHaveAttribute("aria-pressed", "true");
  await openSearchOptions(page);
  const controls = page.getByRole("toolbar", { name: "Build controls" });
  for (const control of [
    controls.locator(".back-to-directory"),
    controls.getByRole("searchbox", { name: "Search cards to add" }),
    controls.getByLabel("Destination"),
    controls.getByLabel("Quantity", { exact: true }),
    controls.getByRole("combobox", { name: "View", exact: true }),
    controls.getByLabel("Sort by"),
    controls.getByRole("button", { name: /^(Fill deck|Build deck)$/ }),
  ])
    await expect(control).toBeVisible();
  await expect(page.locator(".deck-validation-summary .deck-validation-line")).toHaveAttribute("data-stale", "false");
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
  }
  await controls.getByLabel("Destination").selectOption("sideboard");
  const search = controls.getByRole("searchbox", { name: "Search cards to add" });
  await search.fill("Fixture Art 01");
  const results = page.getByRole("group", { name: "Card search results" });
  await expect(results.getByRole("button").first()).toBeEnabled();
  const inputBox = await search.boundingBox();
  const resultsBox = await results.boundingBox();
  expect(resultsBox!.y).toBeGreaterThanOrEqual(inputBox!.y + inputBox!.height);
  await search.press("Enter");
  await expect(board(page, "Sideboard")).toContainText("Fixture Art 01");
  // The options panel was opened above; close it so it does not cover Save.
  await closeSearchOptions(page);
  await saveBuildDraft(page);
  await expect(page.locator(".deck-validation-summary .deck-validation-line")).toHaveAttribute("data-stale", "false");
  await expect(views(page).locator("option")).toHaveText(["List", "Columns", "Stacks"]);
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    for (const view of ["stacks", "list", "columns"]) {
      await views(page).selectOption(view);
      if (view === "stacks") await expect(page.locator(".build-boards--stacks")).toBeVisible();
      else await expect(board(page, "Mainboard").locator(".deck-entry-row").first()).toBeVisible();
      // Build's shared List and Columns render the saved deck's rows and hide empty boards.
      if (view !== "stacks") await expect(board(page, "Companion")).toHaveCount(0);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
    }
  }
  await page.setViewportSize({ width: 1280, height: 844 });
  await views(page).selectOption("columns");
  await board(page, "Mainboard")
    .locator(".deck-entry-row")
    .first()
    .evaluate((row) => row.scrollIntoView({ block: "center" }));
  // Keyboard activation needs no pointer hit-test, so the sticky Build bar cannot intercept it.
  await activateQuantity(board(page, "Mainboard").getByRole("button", { name: "Increase Fixture Art 01 quantity" }));
  await saveBuildDraft(page);
  await expect
    .poll(
      async () =>
        (await savedVersion(page, deckId)).entries.find((entry: { board: string }) => entry.board === "mainboard")
          .quantity,
    )
    .toBe(3);
  await page.reload();
  await expect(page.getByRole("button", { name: "List", exact: true })).toHaveAttribute("aria-pressed", "true");
  await toggle(page).click();
  await expect(views(page)).toHaveValue("stacks");
  await expect(board(page, "Mainboard")).toContainText("3");
  await toggle(page).click();
  await expect(page.getByText(/\d+ rows ·/)).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Sort, filter, and group cards" })).toBeVisible();
  await page.getByRole("button", { name: "Stacks", exact: true }).click();
  await expect(page.locator(".build-boards--stacks")).toBeVisible();
  await expect(page.getByRole("button", { name: /Card actions for/ })).toHaveCount(0);
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);

  await toggle(page).click();
  await page.getByText("Version history", { exact: true }).click();
  await page.getByLabel("Choose a saved deck state").selectOption(originalVersionId);
  await expect(toggle(page)).toBeDisabled();
  await expect(toggle(page)).toHaveAttribute("aria-pressed", "false");
  await expect(toggle(page)).toHaveAttribute("title", "Load the current deck to enter Build mode.");
  await expect(page.getByRole("button", { name: "Restore this version" })).toBeEnabled();
});

test("saved-deck and Build stacks raise their image in place and expose keyboard actions @mobile", async ({
  page,
}, testInfo) => {
  const mobile = testInfo.project.name === "chromium-mobile";
  await page.setViewportSize(mobile ? { width: 390, height: 844 } : { width: 1280, height: 800 });
  const { deckId } = await seedDeck(page, `Image stacks ${testInfo.project.name}`, 2);
  const image = await page.request.get("/test-assets/card.svg");
  await page.route(/\/api\/images\/30000000-0000-4000-8000-00000000000[12]\/-1\/normal$/, (route) =>
    route.fulfill({ response: image }),
  );
  await page.goto(`/#decks/${deckId}`);
  await page.getByRole("button", { name: "Stacks", exact: true }).click();
  for (const view of ["plain", "build"]) {
    if (view === "build") {
      await toggle(page).click();
      await views(page).selectOption("stacks");
      if (mobile) {
        expect(
          await toggle(page).evaluate((button) => {
            const range = document.createRange();
            range.selectNodeContents(button);
            return range.getClientRects().length;
          }),
        ).toBe(1);
      }
    }
    const first = stackCard(page);
    const second = page.getByRole("button", { name: "View Fixture Art 02 card details, quantity 1" });
    const firstFace = first.locator("img");
    await expect.poll(() => firstFace.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
    await expect(first.locator(".card-stack-quantity")).toHaveText("2");
    await expect(second.locator(".card-stack-quantity")).toHaveCount(0);
    await expect(page.getByRole("button", { name: /Card actions for/ })).toHaveCount(0);
    await expect(firstFace).toHaveAttribute("src", /\/normal$/);
    const [strip, lastCard, fullCard] = await Promise.all([
      first.boundingBox(),
      second.boundingBox(),
      firstFace.boundingBox(),
    ]);
    expect(strip!.width).toBeGreaterThanOrEqual(220);
    // A 1280 window starts at the 170px card size, and a short deck stretches its columns by up to 320/220 (#409).
    if (!mobile) expect(strip!.width).toBeCloseTo((170 * 320) / 220, 0);
    await expect(firstFace).toHaveCSS("object-fit", "scale-down");
    expect(lastCard!.y - strip!.y).toBeCloseTo(strip!.height);
    // Saved-deck Stacks uses Build's 1/5.6 strip (#1225, #1408), the 300px card showed 42.86px.
    expect(strip!.height / fullCard!.height).toBeCloseTo(1 / 5.6 / 1.4);
    expect(lastCard!.height).toBeCloseTo(fullCard!.height);
    const firstRow = first.locator("..");
    // Both keep a fixed per-card z-index in stack order (#1304).
    await expect(firstRow).toHaveCSS("z-index", "1");
    await expect(firstRow.locator("..")).toHaveAttribute("data-open-in-place", "true");
    if (mobile) {
      await expect(board(page, "Mainboard").locator(".build-type-columns")).toHaveCSS(
        "grid-template-columns",
        /^\d+(\.\d+)?px$/,
      );
    }
    if (!mobile) {
      // Both open the hovered strip in place (#1169), so they reflow without changing stack order.
      // Scroll up first so the next strip, pushed down by the open face, stays inside the viewport.
      await page.evaluate(() => window.scrollBy({ top: 120, behavior: "instant" }));
      const secondHandle = (await second.elementHandle())!;
      // Read both cards in one frame, so a scroll from the hover cannot shift one read (#1116).
      const gap = () =>
        first.evaluate((a, b) => b.getBoundingClientRect().top - a.getBoundingClientRect().top, secondHandle);
      const gapAtRest = await gap();
      await first.hover();
      await expect(firstRow).toHaveCSS("z-index", "1");
      const firstStrip = (await first.boundingBox())!;
      const openGap = gapAtRest + (firstStrip.width * 7) / 5 - firstStrip.height + 15;
      await expect.poll(gap, { timeout: 3000 }).toBeCloseTo(openGap, 0);
      const next = (await second.boundingBox())!;
      // The next card's name strip sits below the open face; entering it starts the switch.
      await page.mouse.move(next.x + next.width / 2, next.y + 10);
      // Each card keeps its stack-order z-index during the slide (#1304).
      await page.waitForTimeout(330);
      await expect(firstRow).toHaveCSS("z-index", "1");
      await expect(second.locator("..")).toHaveCSS("z-index", "2");
      await first.click({ button: "right" });
      await expect(page.getByRole("menu", { name: "Fixture Art 01 actions" })).toBeVisible();
      await page.keyboard.press("Escape");
      await page.mouse.move(0, 0);
      await secondHandle.dispose();
    }
    await first.press("Shift+Tab");
    await page.keyboard.press("Tab");
    await expect(first).toBeFocused();
    await expect(firstRow).toHaveCSS("z-index", "1");
    await first.press("Shift+F10");
    await expect(page.getByRole("menu", { name: "Fixture Art 01 actions" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(first).toBeFocused();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  }
});

test("saved-deck Stacks uses Build's flow and exposes no Build-only control @mobile", async ({ page }, testInfo) => {
  const mobile = testInfo.project.name === "chromium-mobile";
  await page.setViewportSize(mobile ? { width: 390, height: 844 } : { width: 1280, height: 800 });
  const { deckId } = await seedDeck(page, `Saved flow ${testInfo.project.name}`, 101, true);
  await page.goto(`/#decks/${deckId}`);
  await page.getByRole("button", { name: "Stacks", exact: true }).click();

  const flow = page.locator(".build-boards--stacks");
  const mainboard = page.getByRole("region", { name: "Mainboard", exact: true });
  await expect(flow).toHaveAttribute("data-build-view", "stacks");
  await expect(mainboard).toHaveClass(/deck-board--flow/);
  // Sideboard follows the main groups as a titled group in the one flow, not as a second board section.
  await expect(mainboard.getByRole("region", { name: "Sideboard", exact: true })).toBeVisible();
  // The shared Stacks +/- boxes edit a saved deck now (#1410); Build-only add, select and commander controls stay out.
  const canvas = page.locator(".deck-list-card-column");
  await expect(
    canvas.locator(".build-workspace, .build-card-actions, .build-select-box, .build-select-bar"),
  ).toHaveCount(0);
  await expect(canvas.locator("[draggable='true']")).toHaveCount(0);
  await expect(canvas.getByRole("button", { name: "Choose commander" })).toHaveCount(0);
  await expect(canvas.getByRole("button", { name: /^(Add|Remove) one / }).first()).toBeVisible();
  await expect(canvas.getByRole("button", { name: /Card actions for/ })).toHaveCount(0);

  const geometry = () =>
    flow.evaluate((board) => {
      const main = board.querySelector('[aria-label="Mainboard"]')!;
      const group = main.querySelector(".build-type:not([role=region])")!;
      const title = group.querySelector(":scope > :is(h3, h4)")!;
      const stack = group.querySelector(".card-stack")!;
      const strip = stack.querySelector(".card-stack-card")!.getBoundingClientRect();
      const face = stack.querySelector(".card-stack-face")!.getBoundingClientRect();
      const groups = main.querySelector(".build-groups")!;
      const style = getComputedStyle(title);
      return {
        mainboardClass: main.className,
        titles: [...main.querySelectorAll(".build-type:not(.build-type--commander) > :is(h3, h4)")].map(
          (heading) => `${heading.tagName} ${heading.textContent}`,
        ),
        titleFont: style.fontSize,
        titleMargin: `${style.marginBlockStart}/${style.marginBlockEnd}`,
        gap: getComputedStyle(groups).columnGap,
        wrap: getComputedStyle(groups).flexWrap,
        openInPlace: stack.getAttribute("data-open-in-place"),
        columns: group.querySelectorAll(".build-group").length,
        stripRatio: Number((strip.height / strip.width).toFixed(3)),
        faceRatio: Number((face.height / face.width).toFixed(3)),
      };
    });
  const saved = await geometry();
  expect(saved.openInPlace).toBe("true");
  expect(saved.stripRatio).toBeCloseTo(1 / 5.6, 3);

  await toggle(page).click();
  await views(page).selectOption("stacks");
  // Same flow geometry and rules; Build's empty Commander group is the only extra block (#1408).
  expect(await geometry()).toEqual(saved);
});

test("long stacks continue across columns without losing interactions", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const { deckId } = await seedDeck(page, `Long stacks ${testInfo.project.name}`, 101, true);
  await page.goto(`/#decks/${deckId}`);
  await toggle(page).click();
  await views(page).selectOption("stacks");
  const mainboard = page.locator(".build-type:not([role=region])");
  const sideboard = board(page, "Sideboard");
  await expect(mainboard).toHaveCount(1);
  await expect(mainboard.locator(".build-group")).toHaveCount(4);
  await expect(sideboard.locator(".build-group")).toHaveCount(5);
  for (const cell of await page.locator(".build-group").all()) {
    expect(await cell.locator(".card-stack-item").count()).toBeLessThanOrEqual(12);
  }
  await expect(mainboard.locator(".card-stack-item")).toHaveCount(41);
  await expect(sideboard.locator(".card-stack-item")).toHaveCount(60);
  for (const [region, total] of [
    [mainboard, 42],
    [sideboard, 60],
  ] as const) {
    const renderedQuantity = await region
      .locator(".card-stack-card")
      .evaluateAll((cards) =>
        cards.reduce((sum, card) => sum + Number(card.querySelector(".card-stack-quantity")?.textContent ?? 1), 0),
      );
    expect(renderedQuantity).toBe(total);
  }
  for (const cell of await page.locator(".build-group").all()) {
    const lastCard = cell.locator(".card-stack-card").last();
    const face = lastCard.locator(".card-stack-face");
    expect((await lastCard.boundingBox())!.height).toBeCloseTo((await face.boundingBox())!.height);
  }
  const headings = await mainboard.locator(".build-type > h3, .build-group h4").allTextContents();
  expect(new Set(headings).size).toBe(headings.length);
  const gaps = await page.locator(".build-groups").evaluate((groups) => {
    const betweenTypes = Number.parseFloat(getComputedStyle(groups).columnGap);
    const inner = groups.querySelector(".build-group:not(.build-group--end)")!;
    const inTypeGap = Number.parseFloat(getComputedStyle(inner.parentElement!).columnGap);
    return { betweenTypes, inType: inTypeGap + Number.parseFloat(getComputedStyle(inner).marginInlineEnd) };
  });
  expect(gaps.betweenTypes).toBeGreaterThan(gaps.inType);
  const continuation = mainboard.locator(".build-group").nth(1);
  const card = continuation.locator(".card-stack-card").last();
  await expect(card.locator(".card-stack-placeholder")).not.toBeEmpty();
  await card.hover();
  await expect(card.locator("..")).toHaveAttribute("data-open", "true");
  await card.press("Shift+F10");
  await expect(page.getByRole("menu")).toBeVisible();
  await page.keyboard.press("Escape");
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 800 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  }
});

test("wrapped Build stacks share one left edge and reach the mirrored desktop margin @mobile", async ({
  page,
}, testInfo) => {
  const mobile = testInfo.project.name === "chromium-mobile";
  await page.setViewportSize(mobile ? { width: 390, height: 844 } : { width: 1920, height: 1080 });
  const { deckId } = await seedDeck(page, `Centered blocks ${testInfo.project.name}`, 101, true);
  await page.goto(`/#decks/${deckId}`);
  await toggle(page).click();
  await views(page).selectOption("stacks");
  const groups = page.locator(".build-groups");
  await expect(groups.locator(".build-type").first()).toBeVisible();
  for (const width of mobile ? [390] : [1920, 1280, 390]) {
    await page.setViewportSize({ width, height: width === 1920 ? 1080 : 844 });
    await page.evaluate(() => new Promise(requestAnimationFrame));
    const { rows, left, right, overlaps, scrollWidth } = await groups.evaluate((flow) => {
      const boxes = [...flow.querySelectorAll(".card-stack")].map((stack) => stack.getBoundingClientRect());
      const rowLefts = new Map<number, number>();
      for (const group of flow.children) {
        const { top, left } = group.getBoundingClientRect();
        rowLefts.set(top, Math.min(rowLefts.get(top) ?? left, left));
      }
      const overlaps = boxes.some((a, i) =>
        boxes.slice(i + 1).some((b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom),
      );
      return {
        rows: [...rowLefts.values()],
        left: Math.min(...boxes.map((box) => box.left)),
        right: Math.max(...boxes.map((box) => box.right)),
        overlaps,
        scrollWidth: document.documentElement.scrollWidth,
      };
    });
    expect(rows.length).toBeGreaterThanOrEqual(2);
    for (const rowLeft of rows) expect(rowLeft).toBeCloseTo(rows[0] ?? rowLeft, 0);
    expect(overlaps).toBe(false);
    expect(scrollWidth).toBeLessThanOrEqual(width);
    if (width >= 1280) expect(Math.abs(left - (width - right))).toBeLessThanOrEqual(8);
    if (width === 1920) {
      expect(Math.abs(right - 1780)).toBeLessThanOrEqual(50);
      console.log(`1920×1080: stack edges ${left}px and ${right}px`);
    }
  }
});

test("build-mode View has no Table, and every stored Build view opens Stacks @mobile", async ({ page }, testInfo) => {
  const { deckId } = await seedDeck(page, `Build view fallback ${testInfo.project.name}`);
  await page.goto(`/#decks/${deckId}`);
  for (const stored of ["table", "nonsense", "columns"]) {
    await page.evaluate((value) => localStorage.setItem("mtg-tool.deck-build-view.v1", value), stored);
    await page.reload();
    await toggle(page).click();
    await expect(views(page)).toHaveValue("stacks");
    await expect(page.locator(".build-boards--stacks")).toBeVisible();
  }
  await expect(views(page).locator("option")).toHaveText(["List", "Columns", "Stacks"]);
  await expect(page.getByRole("option", { name: "Table", exact: true })).toHaveCount(0);
});

test("Build's card preview pins below the Cards/Stats tab row in List and Columns", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const { deckId } = await seedDeck(page, `Preview rail ${testInfo.project.name}`, 40, true);
  await page.goto(`/#decks/${deckId}`);
  await toggle(page).click();
  const preview = page.locator(".deck-list-preview");
  for (const view of ["list", "columns"] as const) {
    await views(page).selectOption(view);
    for (const height of [900, 700]) {
      await page.setViewportSize({ width: 1280, height });
      await page.evaluate(() => window.scrollTo(0, 700));
      await page.evaluate(() => new Promise(requestAnimationFrame));
      await page.evaluate(() => new Promise(requestAnimationFrame));
      expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(500);
      const tabs = (await page.locator(".build-tabs").boundingBox())!;
      const rows = page.locator(".deck-list-card-column .deck-entry-row");
      // Hover a row fully in view, so Playwright does not scroll the page back to it.
      let hovered = rows.first();
      for (let index = 0; index < (await rows.count()); index += 1) {
        const box = await rows.nth(index).boundingBox();
        if (box && box.y > tabs.y + tabs.height + 40 && box.y + box.height < height - 40) {
          hovered = rows.nth(index);
          break;
        }
      }
      await hovered.hover();
      await expect(preview).toBeVisible();
      const panel = (await preview.boundingBox())!;
      // The preview keeps the saved deck's free area under the sticky bars, never over the tab row.
      expect(panel.y).toBeGreaterThanOrEqual(tabs.y + tabs.height - 1);
    }
  }
});

test("build-mode List and Columns match the saved deck's rows and tiles @mobile", async ({ page }, testInfo) => {
  const { deckId } = await seedDeck(page, `Build view parity ${testInfo.project.name}`);
  await page.goto(`/#decks/${deckId}`);
  // Build spans the window while the saved deck keeps its column, so compare the row/tile rules, not the container width.
  const metrics = (view: "list" | "columns") =>
    board(page, "Mainboard")
      .locator("li.deck-entry-row")
      .first()
      .evaluate((row, tileView) => {
        const thumb = row.querySelector(".deck-entry-thumbnail");
        const thumbBox = thumb?.getBoundingClientRect();
        const style = getComputedStyle(row);
        const thumbStyle = thumb ? getComputedStyle(thumb) : undefined;
        return {
          display: style.display,
          gap: style.gap,
          padding: style.padding,
          borderRadius: style.borderRadius,
          thumbnail:
            thumb && thumbBox
              ? {
                  // A list row's thumbnail is fixed; a column tile's width follows the window.
                  ...(tileView === "list"
                    ? { width: Math.round(thumbBox.width), height: Math.round(thumbBox.height) }
                    : {}),
                  aspectRatio: thumbStyle?.aspectRatio,
                  objectFit: getComputedStyle(thumb.querySelector("img") ?? thumb).objectFit,
                }
              : null,
        };
      }, view);
  const savedViews = page.locator(".view-switch");
  await savedViews.getByRole("button", { name: "List", exact: true }).click();
  await expect(page.locator(".deck-content").first()).toHaveClass(/deck-content--list/);
  const savedList = await metrics("list");
  await savedViews.getByRole("button", { name: "Columns", exact: true }).click();
  await expect(page.locator(".deck-content").first()).toHaveClass(/deck-content--columns/);
  const savedColumns = await metrics("columns");

  await toggle(page).click();
  await views(page).selectOption("list");
  expect(await metrics("list")).toEqual(savedList);
  await views(page).selectOption("columns");
  expect(await metrics("columns")).toEqual(savedColumns);
});

test("build-mode cards keep one width whatever the saved deck view, and Build always opens on Stacks", async ({
  page,
}, testInfo) => {
  const title = `Build width ${testInfo.project.name} ${randomUUID()}`;
  const { deckId } = await seedDeck(page, title);
  await page.setViewportSize({ width: 1280, height: 844 });
  const widths: Record<string, number[]> = {};
  const openBuild = async (defaultView: string, storedBuildView: string | null) => {
    await page.goto("/#decks");
    await page.evaluate(
      ([card, build]) => {
        localStorage.setItem("mtg-tool.deck-card-view.v1", card ?? "");
        if (build == null) localStorage.removeItem("mtg-tool.deck-build-view.v1");
        else localStorage.setItem("mtg-tool.deck-build-view.v1", build);
      },
      [defaultView, storedBuildView],
    );
    await page.goto(`/#decks/${deckId}`);
    await page.reload();
    await toggle(page).click();
    await expect(page.locator(".build-workspace")).toBeVisible();
    await expect(views(page)).toHaveValue("stacks");
    await expect(page.locator(".build-boards--stacks")).toBeVisible();
  };
  for (const defaultView of ["list", "columns", "stacks"]) {
    // No stored Build view, an unknown one, or a stale Columns one: every entry opens Stacks.
    for (const stored of [null, "nonsense", "columns"]) {
      await openBuild(defaultView, stored);
      (widths.stacks ??= []).push((await board(page, "Mainboard").boundingBox())!.width);
    }
    for (const view of ["list", "columns"]) {
      await views(page).selectOption(view);
      (widths[view] ??= []).push((await board(page, "Mainboard").boundingBox())!.width);
    }
  }
  // A Build view's width never depends on the default deck view.
  for (const list of Object.values(widths)) for (const width of list) expect(width).toBeCloseTo(list[0]!, 0);
});

test("Build always opens on Stacks without changing the saved deck's default view @mobile", async ({
  page,
}, testInfo) => {
  const { deckId } = await seedDeck(page, `Build view default ${testInfo.project.name}`);
  await page.goto(`/#decks/${deckId}`);
  const savedList = page.getByRole("button", { name: "List", exact: true });
  await expect(savedList).toHaveAttribute("aria-pressed", "true");
  await toggle(page).click();
  await expect(views(page)).toHaveValue("stacks");
  await views(page).selectOption("columns");
  await toggle(page).click();
  // Build's picker never reaches the saved deck's own view preference.
  await expect(savedList).toHaveAttribute("aria-pressed", "true");
  await toggle(page).click();
  // Re-entering Build starts on Stacks again, not on the last Build view.
  await expect(views(page)).toHaveValue("stacks");
});
