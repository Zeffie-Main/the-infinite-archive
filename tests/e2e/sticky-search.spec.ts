import { randomUUID } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { openDeckRows } from "./deck-actions-helpers.js";

const origin = "http://127.0.0.1:4311";

type SeededDirectory = {
  cards: Array<Record<string, unknown>>;
  totalCards: number;
  offset: number;
  limit: number;
};

async function mockLocalCardImage(page: Page) {
  await page.route("**/api/images/**", (route) =>
    route.fulfill({
      status: 200,
      contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="420"><rect width="300" height="420" fill="#244236"/></svg>',
    }),
  );
}

/** Sixty directory rows keep every touched page taller than the viewport. */
async function fixtureDirectory(page: Page): Promise<SeededDirectory> {
  const directory = (await (await page.request.get("/api/cards/directory?limit=1")).json()) as SeededDirectory;
  const cards = Array.from({ length: 60 }, (_, index) => ({
    ...directory.cards[0],
    oracleId: `42000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
    printingId: `43000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
    canonicalName: `Sticky fixture ${index}`,
  }));
  return { ...directory, cards, totalCards: cards.length, offset: 0, limit: 60 };
}

function sortFixture<T extends { canonicalName?: unknown; cardName?: unknown; quantity?: unknown }>(
  items: T[],
  sort: string,
  direction: string,
) {
  const key = (item: T) => (sort === "quantity" ? item.quantity : (item.cardName ?? item.canonicalName)) ?? "";
  return [...items].sort((a, b) => {
    const left = String(key(a));
    const right = String(key(b));
    return (left < right ? -1 : left > right ? 1 : 0) * (direction === "asc" ? 1 : -1);
  });
}

async function routeDirectory(page: Page, directory: SeededDirectory) {
  await page.route("**/api/cards/directory?**", (route) => {
    const url = new URL(route.request().url());
    const sort = url.searchParams.get("sort") ?? "name";
    const direction = url.searchParams.get("direction") ?? "asc";
    const cards = sort === "name" ? sortFixture(directory.cards, "name", direction) : directory.cards;
    return route.fulfill({ json: { ...directory, cards } });
  });
}

async function routeCollection(page: Page, directory: SeededDirectory) {
  await page.route(/\/api\/collection\?/, (route) => {
    const url = new URL(route.request().url());
    const sort = url.searchParams.get("sort") ?? "price";
    const direction = url.searchParams.get("direction") ?? "desc";
    const items = directory.cards.map((card, index) => ({
      ...card,
      lotId: `44000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
      cardName: card.canonicalName,
      quantity: 2,
      condition: "near_mint",
      finish: "nonfoil",
      sourceKind: "manual",
      sourceNamespace: "primary-collection",
      comparisonPrice: { state: "missing" },
    }));
    const sorted = sort === "name" || sort === "quantity" ? sortFixture(items, sort, direction) : items;
    return route.fulfill({
      json: {
        sourceNamespace: "primary-collection",
        activeSnapshotId: "80000000-0000-4000-8000-000000000001",
        previousSnapshotId: null,
        sourceKind: "manual",
        totalLots: sorted.length,
        totalQuantity: sorted.length * 2,
        matchingLots: sorted.length,
        matchingQuantity: sorted.length * 2,
        offset: 0,
        limit: 60,
        currentValue: { state: "unknown", reason: "no-known-prices", pricedLots: 0, pricedQuantity: 0 },
        items: sorted,
      },
    });
  });
}

async function seedDeck(page: Page, title: string, entryCount: number) {
  const health = await (await page.request.get("/api/health")).json();
  const headers = { Origin: origin, "x-mtg-tool-write-token": health.writeToken };
  const library = await (await page.request.get("/api/decks")).json();
  const created = await page.request.post("/api/decks", {
    headers,
    data: { title, ...(library.catalogReview ? { expectedCatalogReview: library.catalogReview } : {}) },
  });
  expect(created.ok(), await created.text()).toBe(true);
  const saved = await created.json();
  const document = {
    ...saved.document,
    version: {
      ...saved.document.version,
      entries: Array.from({ length: entryCount }, (_, index) => ({
        entryId: randomUUID(),
        name: `Sticky fixture ${index}`,
        board: "mainboard",
        quantity: 1,
        identity: { state: "known", oracleId: "10000000-0000-4000-8000-000000000001" },
        printing: {
          state: "printing",
          printingId: "20000000-0000-4000-8000-000000000001",
          finish: { state: "exact", value: "nonfoil" },
        },
      })),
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

function serious(violations: Awaited<ReturnType<AxeBuilder["analyze"]>>["violations"]) {
  return violations.filter(({ impact }) => impact === "serious" || impact === "critical");
}

async function expectNoHorizontalOverflow(page: Page) {
  const dimensions = await page.evaluate(() => ({
    width: document.documentElement.clientWidth,
    scrollWidth: document.documentElement.scrollWidth,
  }));
  expect(dimensions.scrollWidth).toBeLessThanOrEqual(dimensions.width);
}

function overlaps(
  a: { x: number; y: number; width: number; height: number },
  b: { x: number; y: number; width: number; height: number },
) {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}

async function expectStickyAt(page: Page, bar: Locator, input: Locator) {
  await expect(bar).toBeVisible();
  expect(await bar.evaluate((element) => getComputedStyle(element).position)).toBe("sticky");
  expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
  const topbar = await page.locator(".topbar").boundingBox();
  expect(topbar).not.toBeNull();
  // The pinned bar meets the top bar exactly; no list row shows between them.
  const top = topbar!.height;
  const box = await bar.boundingBox();
  expect(box).not.toBeNull();
  expect(Math.abs(box!.y - top)).toBeLessThanOrEqual(1);
  await expect(input).toBeVisible();
  const inputBox = await input.boundingBox();
  expect(inputBox).not.toBeNull();
  expect(inputBox!.y).toBeGreaterThanOrEqual(top);
  expect(inputBox!.y + inputBox!.height).toBeLessThanOrEqual((await page.viewportSize())!.height);
}

async function expectPinnedBrowseRow(page: Page, surface: Locator) {
  const panel = surface.locator(".search-panel");
  const toolbar = surface.locator(".directory-toolbar");
  await expect(panel).toBeVisible();
  await expect(toolbar).toBeVisible();
  expect(await toolbar.evaluate((element) => getComputedStyle(element).position)).toBe("sticky");
  const panelBox = (await panel.boundingBox())!;
  const rowBox = (await toolbar.boundingBox())!;
  const gap = rowBox.y - (panelBox.y + panelBox.height);
  expect(gap).toBeGreaterThanOrEqual(-1);
  expect(gap).toBeLessThanOrEqual(8);
  const viewport = page.viewportSize()!;
  const controls = [
    toolbar.getByRole("combobox", { name: /Sort by/ }),
    toolbar.locator(".directory-direction"),
    toolbar.getByRole("button", { name: "Grid", exact: true }),
    toolbar.getByRole("slider", { name: "Card size", exact: true }),
  ];
  for (const control of controls) {
    await expect(control).toBeVisible();
    const box = (await control.boundingBox())!;
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.y + box.height).toBeLessThanOrEqual(viewport.height);
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
  }
}

async function expectFirstTileBelowRow(surface: Locator) {
  const rowBox = (await surface.locator(".directory-toolbar").boundingBox())!;
  const tileBox = (await surface.locator(".browse-tile").first().boundingBox())!;
  expect(tileBox.y).toBeGreaterThanOrEqual(rowBox.y + rowBox.height - 1);
}

async function expectSliderIsTopmost(surface: Locator) {
  const slider = surface.locator(".directory-toolbar").getByRole("slider", { name: "Card size", exact: true });
  await expect(slider).toBeVisible();
  const hit = await slider.evaluate((input) => {
    const box = input.getBoundingClientRect();
    return document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2) === input;
  });
  expect(hit).toBe(true);
}

async function expectShiftTabTileNotCovered(page: Page, surface: Locator) {
  await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
  await surface.locator(".browse-tile").nth(25).locator("button").first().focus();
  await page.evaluate(() => window.scrollTo({ top: 2000, behavior: "instant" }));
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(1000);
  await page.keyboard.press("Shift+Tab");
  await expect.poll(() => page.evaluate(() => window.scrollY)).not.toBe(2000);
  let previousY = -1;
  await expect
    .poll(
      async () => {
        const y = await page.evaluate(() => window.scrollY);
        const stable = y === previousY;
        previousY = y;
        return stable;
      },
      { intervals: [150] },
    )
    .toBe(true);
  const focused = await page.evaluate(() => {
    const active = document.activeElement as HTMLElement | null;
    if (!active) return null;
    const root = active.closest(".browse-page");
    const row = root?.querySelector<HTMLElement>(".directory-toolbar");
    if (!row) return null;
    const box = active.getBoundingClientRect();
    const topmost = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
    return {
      gap: box.top - row.getBoundingClientRect().bottom,
      uncovered: Boolean(topmost && (topmost === active || active.contains(topmost))),
    };
  });
  expect(focused).not.toBeNull();
  expect(focused!.uncovered).toBe(true);
  expect(focused!.gap).toBeGreaterThanOrEqual(-1);
}

test("Filters overlay keeps wheel scrolling off the page behind it @mobile", async ({ page }) => {
  test.setTimeout(60000);
  const directory = await fixtureDirectory(page);
  await mockLocalCardImage(page);
  await routeDirectory(page, directory);
  await page.goto("/#cards");
  await expect(page.locator(".browse-tile")).toHaveCount(60);

  await page.getByRole("button", { name: /^Filters/ }).click();
  const panel = page.locator(".search-filter-panel__body");
  await expect(panel).toBeVisible();
  await panel.evaluate((element) => {
    element.scrollTop = 0;
  });
  const panelBox = await panel.boundingBox();
  expect(panelBox).not.toBeNull();
  const pageBefore = await page.evaluate(() => window.scrollY);
  await page.mouse.move(panelBox!.x + panelBox!.width / 2, panelBox!.y + Math.min(panelBox!.height / 2, 220));
  await page.mouse.wheel(0, 600);
  await expect.poll(() => panel.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
  expect(await page.evaluate(() => window.scrollY)).toBe(pageBefore);

  // At the panel's bottom edge the page still must not inherit the wheel.
  await panel.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  await page.mouse.wheel(0, 600);
  await page.waitForTimeout(250);
  expect(await page.evaluate(() => window.scrollY)).toBe(pageBefore);

  // Outside the box the page is not locked.
  await page.mouse.move(6, 300);
  await page.mouse.wheel(0, 600);
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(pageBefore);

  // The dialog shell still owns focus and the panel is axe-clean.
  await expect(page.locator(".filter-overlay-panel")).toBeVisible();
  expect(serious((await new AxeBuilder({ page }).include(".filter-overlay-panel").analyze()).violations)).toEqual([]);
  await expectNoHorizontalOverflow(page);
});

test("the Filters panel keeps Close, Saved filters and the saved form in view at 1440 x 820", async ({ page }) => {
  test.setTimeout(60000);
  await page.setViewportSize({ width: 1440, height: 820 });
  const directory = await fixtureDirectory(page);
  await mockLocalCardImage(page);
  await routeDirectory(page, directory);
  await page.goto("/#cards");
  await expect(page.locator(".browse-tile")).toHaveCount(60);
  await page.getByRole("button", { name: /^Filters/ }).click();
  const body = page.locator(".search-filter-panel__body");
  await expect(body).toBeVisible();
  await body.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  await expect(page.getByRole("button", { name: "Close filters", exact: true })).toBeInViewport();
  await expect(page.getByRole("button", { name: /^Saved filters/ })).toBeInViewport();
  await page.getByRole("button", { name: /^Saved filters/ }).click();
  await expect(page.getByLabel("Save this combination", { exact: true })).toBeInViewport();
});

test("the pinned Cards search box stays no taller than 80 px when scrolled at 1440 x 820", async ({ page }) => {
  test.setTimeout(60000);
  await page.setViewportSize({ width: 1440, height: 820 });
  const directory = await fixtureDirectory(page);
  await mockLocalCardImage(page);
  await routeDirectory(page, directory);
  await page.goto("/#cards");
  await expect(page.locator(".browse-tile")).toHaveCount(60);
  const search = page.locator(".cards-screen .search-field input").first();
  await page.evaluate(() => window.scrollTo(0, 1400));
  const panel = page.locator(".cards-screen .search-panel");
  await expectStickyAt(page, panel, search);
  const box = await panel.boundingBox();
  expect(box).not.toBeNull();
  expect(box!.height).toBeLessThanOrEqual(80);
});

test("Cards, binder and deck search bars stay pinned while their lists scroll @mobile", async ({ page }, testInfo) => {
  test.setTimeout(90000);
  const directory = await fixtureDirectory(page);
  await mockLocalCardImage(page);
  await routeDirectory(page, directory);
  await routeCollection(page, directory);

  await page.goto("/#cards");
  await expect(page.locator(".browse-tile")).toHaveCount(60);
  const cardsSearch = page.locator(".cards-screen .search-field input").first();
  await cardsSearch.focus();
  expect(await cardsSearch.evaluate((element) => element === document.activeElement)).toBe(true);
  await page.evaluate(() => window.scrollTo(0, 1400));
  await expectStickyAt(page, page.locator(".cards-screen .search-panel"), cardsSearch);
  expect(serious((await new AxeBuilder({ page }).include(".cards-screen").analyze()).violations)).toEqual([]);

  await page.getByRole("link", { name: "Collections", exact: true }).click();
  await expect(page.locator(".collection-overview")).toBeVisible();
  await page.getByRole("link", { name: "Main collection", exact: true }).click();
  const collection = page.locator(".collection-page:not(.collection-overview):visible");
  await expect(collection.locator(".collection-card")).toHaveCount(60);
  const collectionSearch = collection.getByLabel("Card name", { exact: true });
  await page.evaluate(() => window.scrollTo(0, 1400));
  await expectStickyAt(page, collection.locator(".browse-hero-copy"), collectionSearch);
  // Scan the touched pinned controls; the pre-existing collection tile metadata
  // contrast (4.46:1) is outside this change and is reported separately.
  expect(
    serious(
      (await new AxeBuilder({ page }).include(".collection-page:not(.collection-overview) .browse-hero-copy").analyze())
        .violations,
    ),
  ).toEqual([]);

  const deckTitle = `Sticky search ${testInfo.project.name} ${Date.now().toString(36)}`;
  const deckId = await seedDeck(page, deckTitle, 30);
  await page.goto(`/#decks/${deckId}`);
  await openDeckRows(page);
  await expect(page.locator(".deck-content")).toBeVisible();
  const deckSearch = page.locator(".deck-browse-search input");
  await deckSearch.focus();
  expect(await deckSearch.evaluate((element) => element === document.activeElement)).toBe(true);
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  await expectStickyAt(page, page.locator(".deck-construction-controls"), page.locator(".deck-collection-toggle"));
  // The compact name and stats line joins the stuck bar, above the search row.
  const compact = page.locator(".deck-bar-summary");
  await expect(compact).toHaveClass(/is-visible/);
  await expect.poll(() => compact.evaluate((element) => getComputedStyle(element).opacity)).toBe("1");
  await expect(compact.locator(".deck-bar-summary-name")).toHaveText(deckTitle);
  await expect(compact.locator(".deck-validation-line")).toHaveText(
    ((await page.locator(".deck-validation-summary .deck-validation-line").textContent()) ?? "").replace(
      "All changes saved",
      "",
    ),
  );
  const compactBoxes = await page.evaluate(() => {
    const rect = (selector: string) => {
      const box = document.querySelector(selector)!.getBoundingClientRect();
      return { top: box.top, bottom: box.bottom, left: box.left };
    };
    return {
      line: rect(".deck-bar-summary"),
      name: rect(".deck-bar-summary-name"),
      bar: rect(".deck-construction-controls"),
      input: rect(".deck-construction-search-input"),
    };
  });
  expect(compactBoxes.line.top).toBeGreaterThanOrEqual(compactBoxes.bar.top - 1);
  expect(compactBoxes.line.bottom).toBeLessThanOrEqual(compactBoxes.input.top + 1);
  expect(Math.abs(compactBoxes.name.left - compactBoxes.bar.left)).toBeLessThanOrEqual(1);
  await expect
    .poll(async () => {
      const sizes = await page.evaluate(() => ({
        bar: document.querySelector<HTMLElement>(".deck-construction-controls")!.offsetHeight,
        css: Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--deck-bar-height")),
      }));
      return Math.abs(sizes.bar - sizes.css);
    })
    .toBeLessThanOrEqual(1);
  expect(serious((await new AxeBuilder({ page }).include(".deck-content").analyze()).violations)).toEqual([]);
  await expectNoHorizontalOverflow(page);

  // The hover preview starts below the pinned bar.
  const desktop = (await page.viewportSize())!.width > 760;
  const scrollToFraction = (fraction: number) =>
    page.evaluate((value) => {
      const max = document.documentElement.scrollHeight - window.innerHeight;
      const top = Math.round(max * value);
      window.scrollTo({ top, behavior: "instant" });
      return top;
    }, fraction);
  const mid = await scrollToFraction(0.6);
  expect(mid).toBeGreaterThan(0);
  // The compact line joining the stuck bar may trigger scroll anchoring, so only require a scroll.
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
  if (desktop) {
    const barBox = (await page.locator(".deck-construction-controls").boundingBox())!;
    const previewBox = (await page.locator(".deck-list-preview-anchor").boundingBox())!;
    expect(previewBox.y).toBeGreaterThanOrEqual(barBox.y + barBox.height);
  }

  // The Collection toggle returns to the top and pins its wrapper under the top bar.
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  const toggle = page.locator(".deck-collection-toggle");
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  const panel = page.locator("#deck-collection-panel");
  await expect(panel).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
  // Back at the top the line fades out but keeps its reserved height, so the row does not move.
  await expect(compact).not.toHaveClass(/is-visible/);
  await expect.poll(() => compact.evaluate((element) => getComputedStyle(element).opacity)).toBe("0");
  expect(await compact.evaluate((element) => element.getBoundingClientRect().height)).toBeCloseTo(
    compactBoxes.line.bottom - compactBoxes.line.top,
    0,
  );
  const target = await scrollToFraction(0.5);
  expect(target).toBeGreaterThan(0);
  // Scroll anchoring may adjust for the compact line appearing; the fraction still lands mid-list.
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
  const pinned = await page.evaluate(() => {
    const read = (selector: string) => {
      const box = document.querySelector(selector)!.getBoundingClientRect();
      return { x: box.x, right: box.right, top: box.top, bottom: box.bottom, height: box.height };
    };
    return {
      topbar: document.querySelector(".topbar")!.getBoundingClientRect().height,
      bar: read(".deck-construction-controls"),
      wrapper: read(".deck-top-panels"),
      panel: read("#deck-collection-panel"),
      preview: document.querySelector(".deck-list-preview-anchor")?.getBoundingClientRect() ?? null,
    };
  });
  // The wrapper sits under the top bar with the search bar seamless beneath it.
  expect(Math.abs(pinned.wrapper.top - pinned.topbar)).toBeLessThanOrEqual(1);
  expect(Math.abs(pinned.bar.top - pinned.wrapper.bottom)).toBeLessThanOrEqual(1);
  expect(pinned.panel.height).toBeLessThanOrEqual((await page.viewportSize())!.height * 0.6);
  expect(pinned.panel.bottom).toBeLessThan((await page.viewportSize())!.height);
  // The preview starts below the pinned stack, not under it.
  if (desktop) {
    await expect(page.locator(".deck-list-preview-anchor")).toBeVisible();
    expect(pinned.preview).not.toBeNull();
    expect(pinned.preview!.width).toBeGreaterThan(0);
    expect(pinned.preview!.height).toBeGreaterThan(0);
    expect(pinned.preview!.top).toBeGreaterThanOrEqual(pinned.bar.bottom);
  }
  // Scroll a list row behind the pinned wrapper: its left content and quantity
  // must be fully covered, and the wrapper must span the content edge to edge.
  await page.evaluate(() => {
    const cell = document.querySelector(".deck-entry-row .deck-entry-quantity");
    if (!cell) return;
    const top = window.scrollY + cell.getBoundingClientRect().top - 260;
    window.scrollTo({ top: Math.max(0, top), behavior: "instant" });
  });
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
  const coverage = await page.evaluate(() => {
    const rect = (element: Element) => {
      const box = element.getBoundingClientRect();
      return { x: box.x, right: box.right, top: box.top, bottom: box.bottom };
    };
    const wrapperElement = document.querySelector(".deck-top-panels")!;
    const wrapperBox = wrapperElement.getBoundingClientRect();
    const preview = document.querySelector(".deck-list-preview-anchor");
    return {
      wrapper: rect(wrapperElement),
      workspace: rect(document.querySelector(".deck-list-workspace")!),
      bar: rect(document.querySelector(".deck-construction-controls")!),
      card: rect(document.querySelector(".deck-collection-panel")!),
      preview: preview ? rect(preview) : null,
      rows: [...document.querySelectorAll(".deck-entry-row")].map((row) => {
        const rowBox = row.getBoundingClientRect();
        const cell = row.querySelector(".deck-entry-quantity")?.getBoundingClientRect();
        // Sample inside the row/wrapper intersection, not the row centre: rows
        // crossing the wrapper's bottom edge are otherwise visibly uncovered.
        const top = Math.max(rowBox.top, wrapperBox.top);
        const bottom = Math.min(rowBox.bottom, wrapperBox.bottom);
        const sampleY = (top + bottom) / 2;
        const topmost = bottom > top ? document.elementFromPoint(rowBox.x + 20, sampleY) : null;
        return {
          top: rowBox.top,
          bottom: rowBox.bottom,
          cell: cell ? { x: cell.x, right: cell.right } : null,
          leftCovered: topmost ? wrapperElement.contains(topmost) : false,
        };
      }),
    };
  });
  // Full-width wrapper and card centred on the bar, at every width.
  expect(Math.abs(coverage.wrapper.x - coverage.workspace.x)).toBeLessThanOrEqual(1);
  expect(Math.abs(coverage.wrapper.right - coverage.workspace.right)).toBeLessThanOrEqual(1);
  expect(
    Math.abs((coverage.card.x + coverage.card.right) / 2 - (coverage.bar.x + coverage.bar.right) / 2),
  ).toBeLessThanOrEqual(2);
  const behind = coverage.rows.filter((row) => row.bottom > coverage.wrapper.top && row.top < coverage.wrapper.bottom);
  expect(behind.length).toBeGreaterThan(0);
  for (const row of behind) {
    expect(row.leftCovered).toBe(true);
    if (row.cell) {
      expect(row.cell.x).toBeGreaterThanOrEqual(coverage.wrapper.x - 1);
      expect(row.cell.right).toBeLessThanOrEqual(coverage.wrapper.right + 1);
    }
  }
  const panelAfter = (await panel.boundingBox())!;
  expect(Math.abs(panelAfter.y - pinned.panel.top)).toBeLessThanOrEqual(2);
  await expect.poll(() => compact.evaluate((element) => getComputedStyle(element).opacity)).toMatch(/^(0|1)$/);
  await expectNoHorizontalOverflow(page);
  expect(serious((await new AxeBuilder({ page }).include(".deck-content").analyze()).violations)).toEqual([]);

  // Turning it off removes the pinned panel again.
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await expect(panel).toHaveCount(0);
});

test("Pinned Collection panel spans the content and centres its card at 1824 px @mobile", async ({
  page,
}, testInfo) => {
  test.setTimeout(90000);
  const deckId = await seedDeck(page, `Panel column ${testInfo.project.name} ${Date.now().toString(36)}`, 40);
  await page.setViewportSize({ width: 1824, height: 900 });
  await page.goto(`/#decks/${deckId}`);
  await expect(page.locator(".deck-content")).toBeVisible();
  const toggle = page.getByRole("button", { name: "Collection", exact: true });
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  const panel = page.locator("#deck-collection-panel");
  await expect(panel).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
  await page.evaluate(() => {
    const cell = document.querySelector(".deck-entry-row .deck-entry-quantity");
    if (!cell) return;
    const top = window.scrollY + cell.getBoundingClientRect().top - 260;
    window.scrollTo({ top: Math.max(0, top), behavior: "instant" });
  });
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
  await expect(page.locator(".deck-list-preview-anchor")).toBeVisible();
  const boxes = await page.evaluate(() => {
    const rect = (selector: string) => {
      const element = document.querySelector(selector)!;
      const box = element.getBoundingClientRect();
      return {
        x: box.x,
        right: box.right,
        top: box.top,
        bottom: box.bottom,
        width: box.width,
        height: box.height,
      };
    };
    const wrapperElement = document.querySelector(".deck-top-panels")!;
    const wrapperBox = wrapperElement.getBoundingClientRect();
    return {
      wrapper: rect(".deck-top-panels"),
      workspace: rect(".deck-list-workspace"),
      preview: rect(".deck-list-preview-anchor"),
      bar: rect(".deck-construction-controls"),
      card: rect(".deck-collection-panel"),
      rows: [...document.querySelectorAll(".deck-entry-row")].map((row) => {
        const rowBox = row.getBoundingClientRect();
        const cell = row.querySelector(".deck-entry-quantity")?.getBoundingClientRect();
        // Sample inside the row/wrapper intersection, not the row centre.
        const top = Math.max(rowBox.top, wrapperBox.top);
        const bottom = Math.min(rowBox.bottom, wrapperBox.bottom);
        const sampleY = (top + bottom) / 2;
        const topmost = bottom > top ? document.elementFromPoint(rowBox.x + 20, sampleY) : null;
        return {
          top: rowBox.top,
          bottom: rowBox.bottom,
          cell: cell ? { x: cell.x, right: cell.right } : null,
          leftCovered: topmost ? wrapperElement.contains(topmost) : false,
        };
      }),
    };
  });
  // The wrapper spans the content, the card is centred on the bar, and the
  // preview starts below the pinned stack.
  expect(Math.abs(boxes.wrapper.x - boxes.workspace.x)).toBeLessThanOrEqual(1);
  expect(Math.abs(boxes.wrapper.right - boxes.workspace.right)).toBeLessThanOrEqual(1);
  expect(boxes.preview.width).toBeGreaterThan(0);
  expect(boxes.preview.height).toBeGreaterThan(0);
  expect(boxes.preview.top).toBeGreaterThanOrEqual(boxes.wrapper.bottom);
  expect(Math.abs((boxes.card.x + boxes.card.right) / 2 - (boxes.bar.x + boxes.bar.right) / 2)).toBeLessThanOrEqual(2);
  expect(Math.abs(boxes.wrapper.right - boxes.bar.right)).toBeLessThanOrEqual(1);
  // The pinned stack covers both ends of every row hidden behind it.
  const behind = boxes.rows.filter((row) => row.bottom > boxes.wrapper.top && row.top < boxes.wrapper.bottom);
  expect(behind.length).toBeGreaterThan(0);
  for (const row of behind) {
    expect(row.leftCovered).toBe(true);
    if (row.cell) {
      expect(row.cell.x).toBeGreaterThanOrEqual(boxes.wrapper.x - 1);
      expect(row.cell.right).toBeLessThanOrEqual(boxes.wrapper.right + 1);
    }
  }
  // Still pinned after scrolling further.
  await page.evaluate(() => window.scrollBy({ top: 400, behavior: "instant" }));
  const moved = (await panel.boundingBox())!;
  expect(Math.abs(moved.y - boxes.wrapper.top)).toBeLessThanOrEqual(2);
  await expectNoHorizontalOverflow(page);
  expect(serious((await new AxeBuilder({ page }).include(".deck-content").analyze()).violations)).toEqual([]);
  await toggle.click();
});

test("Cards and binder toolbar rows stay pinned under the search bar with one line of chips", async ({ page }) => {
  test.setTimeout(120000);
  await page.setViewportSize({ width: 1280, height: 800 });
  const directory = await fixtureDirectory(page);
  await mockLocalCardImage(page);
  await routeDirectory(page, directory);
  await routeCollection(page, directory);

  const scrollDown = async () => {
    await page.evaluate(() => window.scrollTo({ top: 1400, behavior: "instant" }));
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
  };
  const scrollTop = async () => {
    await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
  };

  await page.goto("/#cards");
  const cards = page.locator(".cards-screen");
  await expect(cards.locator(".browse-tile")).toHaveCount(60);
  await expectFirstTileBelowRow(cards);
  await scrollDown();
  await expectPinnedBrowseRow(page, cards);
  await expectShiftTabTileNotCovered(page, cards);
  await scrollDown();
  await expectPinnedBrowseRow(page, cards);
  const cardName = () => cards.locator(".browse-tile h3").first().textContent();
  const cardsBefore = await cardName();
  await cards.locator(".directory-direction").click();
  await expect(cards.locator(".directory-direction")).toHaveAttribute("aria-label", "Sort descending");
  await expect.poll(cardName).not.toBe(cardsBefore);
  await scrollTop();
  await cards.locator("#catalog-search").fill("t:elf mv<=3");
  await cards.locator("#catalog-search").press("Enter");
  await expect(cards.locator(".directory-toolbar .search-chips")).toContainText("type contains elf");
  await expect(cards.locator(".search-panel-popover")).toHaveCount(0);
  await expectSliderIsTopmost(cards);
  await cards.locator("#catalog-search").fill("t:elf usd>5 usd<1 name:/fixture/ !dragon");
  await cards.locator("#catalog-search").press("Enter");
  const warning = cards.locator(".directory-toolbar > .search-chip-warning");
  await expect(warning).toBeVisible();
  await expect(warning).toContainText("broader than you asked for");
  await expect(cards.locator(".browse-tile").first()).toBeVisible();
  const warningBox = (await warning.boundingBox())!;
  const warningToolbar = (await cards.locator(".directory-toolbar").boundingBox())!;
  const warningChips = (await cards.locator(".directory-chip-scroll").boundingBox())!;
  const warningFirstTile = (await cards.locator(".browse-tile").first().boundingBox())!;
  const viewport = page.viewportSize()!;
  expect(warningBox.x).toBeGreaterThanOrEqual(0);
  expect(warningBox.x).toBeGreaterThanOrEqual(warningToolbar.x - 1);
  expect(warningBox.x + warningBox.width).toBeLessThanOrEqual(viewport.width);
  expect(warningBox.x + warningBox.width).toBeLessThanOrEqual(warningToolbar.x + warningToolbar.width + 1);
  expect(warningBox.y).toBeGreaterThanOrEqual(0);
  expect(warningBox.y + warningBox.height).toBeLessThanOrEqual(viewport.height);
  expect(warningBox.y).toBeGreaterThanOrEqual(warningChips.y + warningChips.height - 1);
  expect(warningFirstTile.y).toBeGreaterThanOrEqual(warningBox.y + warningBox.height - 1);
  const warningClipping = await warning.evaluate((element) => ({
    scrollWidth: element.scrollWidth,
    clientWidth: element.clientWidth,
    scrollHeight: element.scrollHeight,
    clientHeight: element.clientHeight,
    inStrip: element.closest(".directory-chip-scroll") !== null,
  }));
  expect(warningClipping.inStrip).toBe(false);
  expect(warningClipping.scrollWidth).toBeLessThanOrEqual(warningClipping.clientWidth + 1);
  expect(warningClipping.scrollHeight).toBeLessThanOrEqual(warningClipping.clientHeight + 1);

  await page.goto("/#collection");
  await page.getByRole("link", { name: "Main collection", exact: true }).click();
  const binder = page.locator(".collection-page:not(.collection-overview):visible");
  await expect(binder.locator(".collection-card")).toHaveCount(60);
  await expectFirstTileBelowRow(binder);
  await scrollDown();
  await expectPinnedBrowseRow(page, binder);
  const binderName = () => binder.locator(".browse-tile h3").first().textContent();
  const binderBeforeSort = await binderName();
  await binder.getByRole("combobox", { name: /Sort by/ }).selectOption("name");
  await expect.poll(binderName).not.toBe(binderBeforeSort);
  const binderBeforeArrow = await binderName();
  await binder.locator(".directory-direction").click();
  await expect.poll(binderName).not.toBe(binderBeforeArrow);
  await expect(binder.locator(".directory-direction")).toHaveAttribute("aria-label", /Sort (ascending|descending)/);
  await scrollTop();
  await expectFirstTileBelowRow(binder);
  await binder.locator('input[type="search"]').first().fill("t:elf mv<=3");
  await expect(binder.locator(".directory-toolbar .search-chips")).toContainText("type contains elf");
  await expect(binder.locator(".search-panel-popover")).toHaveCount(0);
  await expectSliderIsTopmost(binder);
  await binder.getByRole("button", { name: "Clear collection search" }).click();
  await expect(binder.locator(".directory-toolbar .search-chips")).toHaveCount(0);

  const toolbar = binder.locator(".directory-toolbar");
  const actions = toolbar.locator(".directory-actions");
  const heightBefore = (await toolbar.boundingBox())!.height;
  const actionsWidth = (await actions.boundingBox())!.width;
  const controlWidths = await actions.evaluate((element) =>
    [...element.children].map((child) => child.getBoundingClientRect().width),
  );
  await binder.getByRole("button", { name: /^Filters/ }).click();
  const dialog = page.locator(".collection-filter-overlay");
  await dialog.waitFor();
  for (const label of ["Rare", "Foil", "Near Mint"]) {
    await dialog.getByRole("button", { name: label, exact: true }).click();
  }
  await dialog.locator('select[id$="-language"]').selectOption("en");
  await dialog.getByLabel("Copies from", { exact: true }).fill("1");
  await dialog.getByLabel("Copies to", { exact: true }).fill("10");
  await dialog.getByLabel("$ from", { exact: true }).fill("1");
  await dialog.getByLabel("$ to", { exact: true }).fill("5");
  const typeField = dialog.locator('input[id$="-type-line"]');
  await typeField.fill("Creature");
  await typeField.press("Enter");
  await dialog.getByRole("button", { name: "Close filters", exact: true }).click();
  await expect(toolbar.locator(".directory-chip-scroll .search-chip")).toHaveCount(8);
  expect(Math.abs((await toolbar.boundingBox())!.height - heightBefore)).toBeLessThanOrEqual(1);
  expect(Math.abs((await actions.boundingBox())!.width - actionsWidth)).toBeLessThanOrEqual(1);
  const controlWidthsAfter = await actions.evaluate((element) =>
    [...element.children].map((child) => child.getBoundingClientRect().width),
  );
  for (const [before, after] of controlWidths.map((width, index) => [width, controlWidthsAfter[index]!] as const)) {
    expect(Math.abs(after - before)).toBeLessThanOrEqual(1);
  }
  const chips = await toolbar.locator(".directory-chip-scroll .search-chip").evaluateAll((elements) =>
    elements.map((element) => {
      const box = element.getBoundingClientRect();
      return { top: Math.round(box.top), height: Math.round(box.height) };
    }),
  );
  expect(new Set(chips.map((chip) => chip.top)).size).toBe(1);
  const scrolling = await toolbar.locator(".directory-chip-scroll").evaluate((element) => ({
    clientWidth: element.clientWidth,
    scrollWidth: element.scrollWidth,
  }));
  expect(scrolling.scrollWidth).toBeGreaterThan(scrolling.clientWidth);
  const summaryFixed = await toolbar.locator(".directory-count, .directory-clear-filters").evaluateAll((elements) =>
    elements.map((element) => ({
      text: element.textContent?.trim(),
      clipped: element.scrollWidth > element.clientWidth + 1,
    })),
  );
  expect(summaryFixed.some((element) => element.text === "Clear all")).toBe(true);
  expect(summaryFixed.every((element) => !element.clipped)).toBe(true);
  await expectNoHorizontalOverflow(page);
});

test("Card view keeps its close control clear of the art and actions at desktop and phone widths @mobile", async ({
  page,
}) => {
  test.setTimeout(60000);
  await mockLocalCardImage(page);
  const printingId = "30000000-0000-4000-8000-000000000011";
  for (const [width, height] of [
    [1280, 800],
    [390, 844],
  ] as const) {
    await page.setViewportSize({ width, height });
    await page.goto(`/#cards/printing/${printingId}`);
    const view = page.locator("dialog.card-view");
    const actions = view.locator(".card-view-actions");
    await expect(actions).toBeVisible({ timeout: 15_000 });
    const close = view.getByRole("button", { name: "Close card" });
    const hit = await close.evaluate((button) => {
      const box = button.getBoundingClientRect();
      const target = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
      return target === button || button.contains(target);
    });
    expect(hit).toBe(true);
    const [closeBox, actionsBox, artBox] = await Promise.all([
      close.boundingBox(),
      actions.boundingBox(),
      view.locator(".card-view-art").boundingBox(),
    ]);
    expect(overlaps(closeBox!, actionsBox!)).toBe(false);
    expect(overlaps(closeBox!, artBox!)).toBe(false);
    await expectNoHorizontalOverflow(page);
    await page.keyboard.press("Escape");
    await expect(view).toBeHidden();
  }
});
