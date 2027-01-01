import { randomUUID } from "node:crypto";
import { expect, type Page, test } from "@playwright/test";
import { openDeckRows } from "./deck-actions-helpers.js";

const origin = "http://127.0.0.1:4311";

/** A saved deck with enough rows to scroll the sticky toolbar into place. */
async function seedDeck(page: Page, title: string, cardCount: number) {
  const health = await (await page.request.get("/api/health")).json();
  const headers = { Origin: origin, "x-mtg-tool-write-token": health.writeToken };
  const created = await page.request.post("/api/decks", { headers, data: { title } });
  expect(created.ok(), await created.text()).toBe(true);
  const { document, catalogReview } = await created.json();
  const entries = Array.from({ length: cardCount }, (_, index) => ({
    entryId: randomUUID(),
    name: `Gap Card ${String(index + 1).padStart(2, "0")}`,
    board: "mainboard",
    quantity: 1,
    identity: { state: "unknown", unresolvedId: randomUUID(), reason: "unresolved" },
    printing: { state: "unlocked" },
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
  return { deckId: document.deckId as string };
}

const precon = {
  id: "gap_precon",
  name: "Gap Precon",
  setCode: "gap",
  setName: "Gap Set",
  releaseDate: "2026-01-01",
  commanderName: "Gap Commander",
  commanderImage: null,
  commanderTypeLine: "Legendary Creature — Gap",
  colorIdentity: ["G"],
};
const preconEntries = [
  { name: "Gap Commander", board: "commander" },
  ...Array.from({ length: 40 }, (_, index) => ({ name: `Gap Card ${index + 1}`, board: "mainboard" })),
].map((entry, index) => ({
  ...entry,
  entryId: `60000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
  quantity: 1,
  identity: { state: "unknown", unresolvedId: `70000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}` },
  printing: { state: "unlocked" },
}));

/** Authored precon responses: the Explore view never reads a live precon projection in this spec. */
async function stubPrecon(page: Page) {
  await page.route("**/api/precons", (route) => route.fulfill({ json: { precons: [precon] } }));
  await page.route("**/api/precons/*/facts", (route) =>
    route.fulfill({
      json: {
        entries: preconEntries,
        facts: preconEntries.map((entry) => ({
          entryId: entry.entryId,
          manaValue: { state: "unknown", reason: "unresolved" },
          type: { state: "unknown", reason: "unresolved" },
          colors: { state: "unknown", reason: "unresolved" },
          rarity: { state: "unknown", reason: "unresolved" },
          set: { state: "unknown", reason: "unresolved" },
          manaCost: { state: "unknown", reason: "unresolved" },
          art: { state: "unknown", reason: "unresolved" },
        })),
        tokens: [],
      },
    }),
  );
  await page.route("**/api/precons/*", (route) =>
    route.fulfill({
      json: {
        ...precon,
        type: "Commander Deck",
        cardCount: preconEntries.length,
        commanders: [],
        mainBoard: [],
        tokens: [],
      },
    }),
  );
}

async function settle(page: Page) {
  await page.evaluate(() => document.fonts.ready);
  await page.evaluate(
    () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
  );
}

/**
 * The sticky bar's bottom, the Search cards box, the preview content and the first card the
 * user can see below the toolbar. The preview sits beside the toolbar now, so its top is
 * measured against the bar, not the toolbar's bottom.
 */
async function geometry(page: Page) {
  return page.evaluate(() => {
    const bar = document.querySelector<HTMLElement>(
      ".decks-screen--precon .precon-detail-sticky, .deck-construction-controls",
    );
    const toolbar = document.querySelector<HTMLElement>(".deck-list-toolbar");
    const actions = document.querySelector<HTMLElement>(".deck-list-actions");
    const views = document.querySelector<HTMLElement>(".view-switch");
    const firstView = views?.querySelector<HTMLElement>("button") ?? null;
    const workspace = document.querySelector<HTMLElement>(".deck-list-workspace");
    const input = document.querySelector<HTMLElement>(".deck-browse-search input");
    const column = document.querySelector<HTMLElement>(".deck-list-card-column");
    const preview = document.querySelector<HTMLElement>(".deck-list-preview");
    if (!bar || !toolbar || !actions || !views || !firstView || !workspace || !input || !column)
      throw new Error("Deck card toolbar geometry is incomplete");
    const toolbarRect = toolbar.getBoundingClientRect();
    const actionsRect = actions.getBoundingClientRect();
    const viewsRect = views.getBoundingClientRect();
    const firstViewRect = firstView.getBoundingClientRect();
    const workspaceRect = workspace.getBoundingClientRect();
    const barRect = bar.getBoundingClientRect();
    const inputRect = input.getBoundingClientRect();
    const columnRect = column.getBoundingClientRect();
    // On mobile the controls stay on one row and the search box shrinks; the lowest control
    // is still the bottom of the search section.
    const controls = [...toolbar.querySelectorAll<HTMLElement>("input, button, select, fieldset")]
      .map((element) => element.getBoundingClientRect())
      .filter((rect) => rect.width > 0 && rect.height > 0);
    const controlsBottom = Math.max(...controls.map((rect) => rect.bottom));
    const rows = [...document.querySelectorAll<HTMLElement>(".deck-entry-row, .card-stack-item")]
      .map((element) => element.getBoundingClientRect())
      .filter((rect) => rect.width > 0 && rect.height > 0 && rect.bottom > toolbarRect.bottom + 1)
      .sort((left, right) => left.top - right.top);
    const board = document.querySelector<HTMLElement>(".deck-list-card-column .deck-board");
    const atRest = window.scrollY < 1;
    const cardTop = atRest
      ? (board?.getBoundingClientRect().top ?? rows[0]?.top ?? null)
      : rows[0]
        ? Math.max(rows[0].top, toolbarRect.bottom)
        : (board?.getBoundingClientRect().top ?? null);
    if (cardTop === null) throw new Error("No card sits below the toolbar");
    const previewRect = preview?.getBoundingClientRect();
    return {
      scrollY: window.scrollY,
      scale: Number(getComputedStyle(document.documentElement).getPropertyValue("--viewport-scale")) || 1,
      barBottom: barRect.bottom,
      toolbarTop: toolbarRect.top,
      toolbarBottom: toolbarRect.bottom,
      toolbarLeft: toolbarRect.left,
      toolbarRight: toolbarRect.right,
      actionsLeft: actionsRect.left,
      actionsRight: actionsRect.right,
      barRight: barRect.right,
      barIsAddBar: bar.classList.contains("deck-construction-controls"),
      viewsLeft: viewsRect.left,
      firstViewLeft: firstViewRect.left,
      workspaceLeft: workspaceRect.left,
      workspaceWidth: workspaceRect.width,
      inputWidth: inputRect.width,
      inputTop: inputRect.top,
      inputLeft: inputRect.left,
      inputRight: inputRect.right,
      inputBottom: inputRect.bottom,
      controlsBottom,
      cardTop,
      columnLeft: columnRect.left,
      columnRight: columnRect.right,
      previewTop: previewRect && previewRect.height > 0 ? previewRect.top : null,
    };
  });
}

function gapAbove(value: Awaited<ReturnType<typeof geometry>>) {
  return value.inputTop - value.barBottom;
}

function gapBelow(value: Awaited<ReturnType<typeof geometry>>) {
  return value.cardTop - value.controlsBottom;
}

function expectEvenGaps(value: Awaited<ReturnType<typeof geometry>>, label: string) {
  const above = gapAbove(value);
  const below = gapBelow(value);
  // ±1px absorbs fractional boxes from viewport scaling between 768 and 1280 and the
  // Explore info box's 1px editor border.
  if (value.previewTop !== null) {
    expect(
      Math.abs(value.previewTop - value.barBottom - above),
      `${label}: preview gap matches the search gap`,
    ).toBeLessThanOrEqual(1);
  }
  expect(Math.abs(below - above), `${label}: gap below the search section matches the gap above`).toBeLessThanOrEqual(
    1,
  );
  expect(above, `${label}: the search section stays below the sticky bar`).toBeGreaterThanOrEqual(0);
}

function expectOutcrop(value: Awaited<ReturnType<typeof geometry>>, label: string) {
  // One compact tab: search immediately left of the first view button, flush with the
  // bar's right edge, and never stretched to the content's left edge. ±1px covers the
  // viewport scale between 768 and 1280.
  const searchToViews = value.firstViewLeft - value.inputRight;
  expect(searchToViews, `${label}: the Search cards box sits next to the view buttons`).toBeGreaterThanOrEqual(-1);
  expect(searchToViews, `${label}: the Search cards box sits next to the view buttons`).toBeLessThanOrEqual(8);
  expect(value.inputWidth, `${label}: the Search cards box stays compact`).toBeLessThanOrEqual(330);
  expect(
    Math.abs((value.inputLeft - value.actionsLeft) / value.scale - 10),
    `${label}: the tab keeps 10px of padding before the search box`,
  ).toBeLessThanOrEqual(1);
  if (value.barIsAddBar) {
    expect(
      Math.abs(value.actionsRight - value.barRight),
      `${label}: the tab's right edge meets the Add-a-card bar's right edge`,
    ).toBeLessThanOrEqual(1);
  }
  expect(
    Math.abs(value.actionsRight - value.columnRight),
    `${label}: the group is right-aligned in the cards column`,
  ).toBeLessThanOrEqual(1);
  // The 40% floor is a desktop check: four inline controls cannot leave that much space
  // on a phone, where the tab keeps a small visible inset from the column's left edge.
  if (value.workspaceWidth >= 600) {
    expect(value.inputLeft, `${label}: the tab is not at the content's left edge`).toBeGreaterThan(
      value.workspaceLeft + value.workspaceWidth * 0.4,
    );
  } else {
    expect(value.inputLeft, `${label}: the tab keeps an inset from the column's left edge`).toBeGreaterThan(
      value.columnLeft + 1,
    );
  }
}

async function scrollTo(page: Page, top: number) {
  await page.evaluate((value) => window.scrollTo({ top: value, behavior: "instant" }), top);
  await settle(page);
  // A reload or a focused control can restore a few pixels after the first frame; keep
  // pinning the resting position so the measurements never read a half-scrolled layout.
  if (top === 0) {
    await expect
      .poll(async () => {
        const y = await page.evaluate(() => window.scrollY);
        if (y !== 0) await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
        return y;
      })
      .toBe(0);
  }
}

/** The condensing Explore header republishes its height a frame after a scroll; wait for the toolbar to catch up. */
async function waitStuck(page: Page) {
  await expect
    .poll(
      async () => {
        const value = await geometry(page);
        return Math.abs(value.toolbarTop - value.barBottom);
      },
      { message: "the sticky toolbar settles under the sticky bar" },
    )
    .toBeLessThanOrEqual(1);
}

async function expectView(page: Page, scope: "saved" | "precon", view: "List" | "Columns" | "Stacks", width: number) {
  const root = scope === "precon" ? page.locator(".precon-detail") : page;
  await root.getByRole("button", { name: view, exact: true }).click();
  await expect(page.locator(view === "Stacks" ? ".card-stack-item" : ".deck-entry-row").first()).toBeVisible();
  if (view === "Stacks") {
    // Stacks' centred card columns have their own vertical rhythm; the shared toolbar
    // contract is the strip and the sticky top, checked at both scroll positions.
    for (const top of [0, 1500]) {
      await scrollTo(page, top);
      if (top > 0) await waitStuck(page);
      const value = await geometry(page);
      expectOutcrop(value, `${scope} ${view} @${width} at ${value.scrollY}`);
      expect(value.inputTop - value.barBottom, `${scope} ${view}: search gap below the bar`).toBeGreaterThanOrEqual(0);
      if (value.scrollY > 0) {
        expect(
          Math.abs(value.toolbarTop - value.barBottom),
          `${scope} ${view}: the toolbar is stuck under the sticky bar`,
        ).toBeLessThanOrEqual(1);
      }
    }
    return;
  }
  await ratioChecks(page, `${scope} ${view} @${width}`);
}

async function ratioChecks(page: Page, label: string) {
  await scrollTo(page, 0);
  const resting = await geometry(page);
  expectOutcrop(resting, `${label} at rest`);
  expectEvenGaps(resting, `${label} at rest`);
  await scrollTo(page, 1500);
  await waitStuck(page);
  const stuck = await geometry(page);
  expect(stuck.scrollY, `${label}: the page scrolls to stick the toolbar`).toBeGreaterThan(0);
  expect(
    Math.abs(stuck.toolbarTop - stuck.barBottom),
    `${label}: the toolbar is stuck under the sticky bar`,
  ).toBeLessThanOrEqual(1);
  expectOutcrop(stuck, `${label} stuck`);
  expectEvenGaps(stuck, `${label} stuck`);
}

test("card search, preview and first card keep one even gap under the sticky bar @mobile", async ({
  page,
}, testInfo) => {
  test.setTimeout(180_000);
  const { deckId } = await seedDeck(page, `Toolbar gap ${testInfo.project.name} ${Date.now().toString(36)}`, 40);
  await stubPrecon(page);

  for (const width of testInfo.project.name === "chromium-mobile" ? [390] : [1280, 768]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`/#decks/${deckId}`);
    await openDeckRows(page);
    await expect(page.locator(".deck-entry-row").first()).toBeVisible();
    for (const view of ["List", "Columns", "Stacks"] as const) {
      await expectView(page, "saved", view, width);
    }

    // Long search text stays inside the box and never widens the section.
    await scrollTo(page, 0);
    await page.getByRole("button", { name: "List", exact: true }).click();
    await page.locator(".deck-browse-search input").fill("a very long card search that should never escape the field");
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth),
    ).toBe(true);
    await page.locator(".deck-browse-search input").fill("");

    await page.goto("/#decks/explore/gap_precon");
    const detail = page.locator(".precon-detail");
    await expect(detail.getByRole("heading", { name: "Gap Precon", exact: true })).toBeVisible();
    for (const view of ["List", "Columns", "Stacks"] as const) {
      await expectView(page, "precon", view, width);
    }
  }
});

test("the sticky outcrop hides cards only under its own backdrop @mobile", async ({ page }, testInfo) => {
  test.setTimeout(120_000);
  const { deckId } = await seedDeck(page, `Outcrop ${testInfo.project.name} ${Date.now().toString(36)}`, 40);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`/#decks/${deckId}`);
  await openDeckRows(page);
  await page.getByRole("button", { name: "List", exact: true }).click();
  await expect(page.locator(".deck-entry-row").first()).toBeVisible();
  await scrollTo(page, 1500);
  await waitStuck(page);

  const check = await page.evaluate(() => {
    const toolbar = document.querySelector<HTMLElement>(".deck-list-toolbar")!;
    const actions = document.querySelector<HTMLElement>(".deck-list-actions")!;
    const column = document.querySelector<HTMLElement>(".deck-list-card-column")!;
    const toolbarBox = toolbar.getBoundingClientRect();
    const actionsBox = actions.getBoundingClientRect();
    const columnBox = column.getBoundingClientRect();
    const y = toolbarBox.top + toolbarBox.height / 2;
    const row = [...document.querySelectorAll<HTMLElement>(".deck-entry-row")]
      .map((element) => ({ element, box: element.getBoundingClientRect() }))
      .filter(({ box }) => box.top <= y && box.bottom >= y && box.left < actionsBox.left - 4)
      .sort((left, right) => left.box.left - right.box.left)[0];
    const leftHit = row ? document.elementFromPoint(Math.max(columnBox.left + 16, row.box.left + 16), y) : null;
    const rightHit = document.elementFromPoint(actionsBox.left + 24, y);
    return {
      rowFound: Boolean(row),
      leftInRow: row ? row.element.contains(leftHit) : false,
      rightInActions: rightHit ? actions.contains(rightHit) : false,
      toolbarBackdrop: getComputedStyle(toolbar).backgroundColor,
      outcropBackdrop: getComputedStyle(actions).backgroundColor,
    };
  });

  expect(check.rowFound, "a card row sits behind the outcrop row").toBe(true);
  expect(check.leftInRow, "the card is readable left of the outcrop, not behind a backdrop").toBe(true);
  expect(check.rightInActions, "the outcrop covers cards beneath itself").toBe(true);
  expect(check.toolbarBackdrop, "the toolbar rail stays transparent").toBe("rgba(0, 0, 0, 0)");
  expect(check.outcropBackdrop, "the outcrop carries the opaque backdrop").toBe("rgb(21, 21, 21)");
});

test("an open deck and precon keep a readable width on a wide window, Build mode fills it", async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name === "chromium-mobile", "a wide desktop window only");
  const { deckId } = await seedDeck(page, `Page width ${testInfo.project.name} ${Date.now().toString(36)}`, 5);
  await stubPrecon(page);
  await page.setViewportSize({ width: 1920, height: 900 });
  const box = (selector: string) =>
    page.locator(selector).evaluate((element) => {
      const { left, right } = element.getBoundingClientRect();
      return { left, right: document.documentElement.clientWidth - right, width: right - left };
    });

  await page.goto(`/#decks/${deckId}`);
  await openDeckRows(page);
  await page.getByRole("button", { name: "List", exact: true }).click();
  await expect(page.locator(".deck-entry-row").first()).toBeVisible();
  const deck = await box(".decks-screen--detail");
  expect(deck.width).toBeCloseTo(1436, 0);
  expect(Math.abs(deck.left - deck.right), "the deck is centered").toBeLessThanOrEqual(1);

  await page.locator(".deck-build-toggle").click();
  await expect(page.locator(".decks-screen--build")).toBeVisible();
  expect((await box(".decks-screen--build")).width, "Build mode fills the page").toBeGreaterThan(1750);

  await page.goto("/#decks/explore/gap_precon");
  await expect(page.locator(".precon-detail .deck-entry-row").first()).toBeVisible();
  const detail = await box(".decks-screen--precon");
  expect(detail.width).toBeCloseTo(1436, 0);
  expect(Math.abs(detail.left - detail.right), "the precon is centered").toBeLessThanOrEqual(1);
});
