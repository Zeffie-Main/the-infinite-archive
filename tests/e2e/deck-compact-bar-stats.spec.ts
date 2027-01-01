import { randomUUID } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";

const origin = "http://127.0.0.1:4311";
const artOracleId = "40000000-0000-4000-8000-000000000001";
const artPrintingId = "30000000-0000-4000-8000-000000000001";

async function seedDeck(page: Page, title: string) {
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
      entries: Array.from({ length: 12 }, () => ({
        entryId: randomUUID(),
        name: "Fixture Art 01",
        board: "mainboard",
        quantity: 1,
        identity: { state: "known", oracleId: artOracleId },
        printing: {
          state: "printing",
          printingId: artPrintingId,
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

type Box = { x: number; y: number; width: number; height: number; right: number; bottom: number };

function readGeometry(page: Page) {
  return page.evaluate(() => {
    const box = (selector: string): Box => {
      const rect = document.querySelector(selector)!.getBoundingClientRect();
      return { x: rect.x, y: rect.y, width: rect.width, height: rect.height, right: rect.right, bottom: rect.bottom };
    };
    const list = document.querySelector<HTMLElement>(".deck-list-workspace")!;
    const listRect = list.getBoundingClientRect();
    return {
      bar: box(".deck-construction-controls"),
      search: box(".deck-construction-search-field"),
      register: box(".deck-construction-controls .deck-collection-toggle"),
      summary: box(".deck-bar-summary"),
      stats: box(".deck-bar-stats-slot"),
      list: {
        x: listRect.x,
        width: listRect.width,
        height: listRect.height,
        docTop: listRect.top + window.scrollY,
      },
      barHeight: document.querySelector<HTMLElement>(".deck-construction-controls")!.offsetHeight,
      viewport: window.innerWidth,
    };
  });
}

const opacity = (page: Page, selector: string) =>
  page.locator(selector).evaluate((element) => getComputedStyle(element).opacity);

test("Compact deck bar: the stats button takes its place in the row beside Collection @mobile", async ({
  page,
}, testInfo) => {
  test.setTimeout(90000);
  const title = `Compact stats ${testInfo.project.name} ${Date.now().toString(36)}`;
  const deckId = await seedDeck(page, title);
  await page.route("**/api/decks/*/versions/*/facts", async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    body.facts = body.facts.map((fact: { manaValue: unknown }) => ({
      ...fact,
      manaValue: { state: "known", value: 1 },
    }));
    await route.fulfill({ response, json: body });
  });
  const width = testInfo.project.name === "chromium-mobile" ? 390 : 1280;
  const height = width === 390 ? 844 : 800;
  await page.setViewportSize({ width, height });
  await page.goto(`/#decks/${deckId}`);
  await expect(page.locator(".deck-content")).toBeVisible();
  await expect(page.locator(".deck-header-actions .deck-stats-trigger")).toBeVisible();

  const bar = page.locator(".deck-construction-controls");
  const barStats = bar.locator(".deck-bar-stats-slot .deck-stats-trigger");
  await expect(barStats).toHaveCount(1);
  await expect(barStats).toBeHidden();
  await expect(page.getByRole("button", { name: "Mana curve", exact: true })).toHaveCount(0);
  // At page top the compact line is mounted but invisible and still reserves its space.
  const hiddenTop = await readGeometry(page);
  const barStatsInBar = bar.getByRole("button", { name: "Deck stats", exact: true });
  await expect(barStatsInBar).toHaveCount(0);
  expect(await opacity(page, ".deck-bar-summary")).toBe("0");
  await expect(bar.locator(".deck-bar-stats-slot")).toHaveAttribute("hidden", "");
  expect(await page.locator(".deck-bar-stats-slot").evaluate((element) => getComputedStyle(element).display)).toBe(
    "none",
  );
  expect(
    await page.locator(".deck-bar-summary").evaluate((element) => getComputedStyle(element).transitionDuration),
  ).toContain("0.15s");
  // The hidden stats button is out of the tab order.
  await page.locator(".deck-construction-controls .deck-collection-toggle").focus();
  await page.keyboard.press("Tab");
  expect(await barStats.evaluate((element) => element === document.activeElement)).toBe(false);

  // The register (archive) toggle sits at the right end of the search row, as it did before the temp curve button.
  expect(Math.abs(hiddenTop.register.right - hiddenTop.bar.right)).toBeLessThanOrEqual(1);
  expect(hiddenTop.register.width).toBe(44);
  expect(Math.abs(hiddenTop.register.bottom - (hiddenTop.bar.bottom - 7))).toBeLessThanOrEqual(1);

  await page.evaluate(() => window.scrollTo({ top: document.body.scrollHeight, behavior: "instant" }));
  await expect(bar.locator(".deck-bar-summary")).toHaveClass(/is-visible/);
  await expect(barStats).toBeVisible();
  await expect(barStatsInBar).toBeVisible();
  await expect(bar.locator(".deck-bar-stats-slot")).not.toHaveAttribute("hidden", "");
  await expect.poll(() => opacity(page, ".deck-bar-summary")).toBe("1");
  const shown = await readGeometry(page);

  // Showing the compact line adds the stats button to the row: the search field shrinks and
  // Collection moves left; the bar and list keep their boxes.
  expect(shown.register.x).toBeLessThan(hiddenTop.register.x);
  expect(shown.register.width).toBe(hiddenTop.register.width);
  expect(shown.register.height).toBe(hiddenTop.register.height);
  expect(Math.abs(shown.register.y - shown.bar.y - (hiddenTop.register.y - hiddenTop.bar.y))).toBeLessThanOrEqual(1);
  expect(shown.search.x).toBe(hiddenTop.search.x);
  expect(shown.search.width).toBeLessThan(hiddenTop.search.width);
  expect(Math.abs(shown.search.y - shown.bar.y - (hiddenTop.search.y - hiddenTop.bar.y))).toBeLessThanOrEqual(1);
  expect(shown.bar.x).toBe(hiddenTop.bar.x);
  expect(shown.bar.width).toBe(hiddenTop.bar.width);
  expect(shown.bar.height).toBe(hiddenTop.bar.height);
  expect(shown.barHeight).toBe(hiddenTop.barHeight);
  expect(shown.list.x).toBe(hiddenTop.list.x);
  expect(shown.list.width).toBe(hiddenTop.list.width);
  expect(shown.list.height).toBe(hiddenTop.list.height);
  expect(Math.abs(shown.list.docTop - hiddenTop.list.docTop)).toBeLessThanOrEqual(1);

  // The stats button is last in the row, right of Collection, with the same 44 px box and gap.
  const rowGap = shown.register.x - (shown.search.x + shown.search.width);
  expect(Math.abs(shown.stats.width - 44)).toBeLessThanOrEqual(1);
  expect(Math.abs(shown.stats.height - 44)).toBeLessThanOrEqual(1);
  expect(shown.stats.x).toBeGreaterThanOrEqual(shown.register.x + shown.register.width - 1);
  expect(Math.abs(shown.stats.x - (shown.register.x + shown.register.width) - rowGap)).toBeLessThanOrEqual(1);
  expect(Math.abs(shown.stats.y - shown.register.y)).toBeLessThanOrEqual(1);
  expect(Math.abs(shown.stats.x + shown.stats.width - shown.bar.right)).toBeLessThanOrEqual(1);
  expect(shown.stats.x + shown.stats.width).toBeLessThanOrEqual(width);

  // Scrolling back out hides the stats button again and restores the row and the list.
  await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
  await expect(bar.locator(".deck-bar-summary")).not.toHaveClass(/is-visible/);
  await expect.poll(() => opacity(page, ".deck-bar-summary")).toBe("0");
  await expect(bar.locator(".deck-bar-stats-slot")).toHaveAttribute("hidden", "");
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
  const hiddenAgain = await readGeometry(page);
  expect(hiddenAgain.register).toEqual(hiddenTop.register);
  expect(hiddenAgain.search).toEqual(hiddenTop.search);
  expect(hiddenAgain.bar).toEqual(hiddenTop.bar);
  expect(hiddenAgain.barHeight).toBe(hiddenTop.barHeight);
  expect(hiddenAgain.list.x).toBe(hiddenTop.list.x);
  expect(hiddenAgain.list.width).toBe(hiddenTop.list.width);
  expect(hiddenAgain.list.height).toBe(hiddenTop.list.height);
  expect(Math.abs(hiddenAgain.list.docTop - hiddenTop.list.docTop)).toBeLessThanOrEqual(1);

  await page.evaluate(() => window.scrollTo({ top: document.body.scrollHeight, behavior: "instant" }));
  await expect(bar.locator(".deck-bar-summary")).toHaveClass(/is-visible/);
  await expect.poll(() => opacity(page, ".deck-bar-summary")).toBe("1");
  await expect(barStats).toBeVisible();

  const panel = page.locator(".deck-stats-popover");
  await barStats.hover();
  await expect(panel).toBeVisible();
  await expect(barStats).toHaveAttribute("aria-expanded", "true");
  await expect(panel.getByRole("heading", { name: "Mana curve" })).toBeVisible();
  await expect(panel.getByTitle("12 nonland cards at mana value 1")).toBeVisible();
  const panelBox = (await panel.boundingBox())!;
  expect(panelBox.x).toBeGreaterThanOrEqual(0);
  expect(panelBox.x + panelBox.width).toBeLessThanOrEqual(width);
  expect(panelBox.y).toBeGreaterThanOrEqual(0);
  expect(panelBox.y + panelBox.height).toBeLessThanOrEqual(height);
  await page.mouse.move(4, 4);
  await expect(panel).toHaveCount(0);

  await barStats.focus();
  await expect(panel).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);
  expect(await barStats.evaluate((element) => element === document.activeElement)).toBe(true);

  await barStats.click();
  await expect(page.locator(".deck-stats-pinned")).toBeVisible();
  await expect(barStats).toHaveAttribute("aria-controls", "deck-stats-pinned");
  await barStats.click();
  await expect(page.locator(".deck-stats-pinned")).toHaveCount(0);
  await page.mouse.move(4, 4);

  // Reduced motion removes the opacity transitions.
  await page.emulateMedia({ reducedMotion: "reduce" });
  expect(
    await page.locator(".deck-bar-summary").evaluate((element) => getComputedStyle(element).transitionDuration),
  ).toBe("0s");

  // Removing the button gives its width back to the search field and shifts Collection right.
  const withoutButton = await page.evaluate(() => {
    const rect = (selector: string) => {
      const box = document.querySelector(selector)!.getBoundingClientRect();
      return { x: box.x, y: box.y, width: box.width, height: box.height };
    };
    const before = {
      register: rect(".deck-construction-controls .deck-collection-toggle"),
      search: rect(".deck-construction-search-field"),
      bar: rect(".deck-construction-controls"),
    };
    document.querySelector(".deck-bar-stats-slot")?.remove();
    return {
      before,
      after: {
        register: rect(".deck-construction-controls .deck-collection-toggle"),
        search: rect(".deck-construction-search-field"),
        bar: rect(".deck-construction-controls"),
      },
    };
  });
  expect(withoutButton.after.register.x).toBeGreaterThan(withoutButton.before.register.x);
  expect(withoutButton.after.search.width).toBeGreaterThan(withoutButton.before.search.width);
  expect(withoutButton.after.bar.height).toBe(withoutButton.before.bar.height);
  expect(Math.abs(withoutButton.after.register.x - hiddenTop.register.x)).toBeLessThanOrEqual(1);

  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(
    (await new AxeBuilder({ page }).include(".deck-construction-controls").analyze()).violations.filter(
      ({ impact }) => impact === "serious" || impact === "critical",
    ),
  ).toEqual([]);
});

test("Open collection mode and pinned stats keep the toolbar flush under the compact bar and the stats button beside Collection @mobile", async ({
  page,
}, testInfo) => {
  test.setTimeout(90000);
  const title = `Panel geometry ${testInfo.project.name} ${Date.now().toString(36)}`;
  const deckId = await seedDeck(page, title);
  const width = testInfo.project.name === "chromium-mobile" ? 390 : 1280;
  await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
  await page.goto(`/#decks/${deckId}`);
  await expect(page.locator(".deck-content")).toBeVisible();

  const bar = page.locator(".deck-construction-controls");
  const compact = bar.locator(".deck-bar-summary");
  const collection = bar.locator(".deck-collection-toggle");
  const stats = bar.locator(".deck-bar-stats-slot .deck-stats-trigger");
  const read = () =>
    page.evaluate(() => {
      const box = (selector: string) => {
        const element = document.querySelector(selector);
        if (!element) throw new Error(`missing ${selector}`);
        const rect = element.getBoundingClientRect();
        return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom };
      };
      return {
        bar: box(".deck-construction-controls"),
        toolbar: box(".deck-list-toolbar"),
        collection: box(".deck-construction-controls .deck-collection-toggle"),
        stats: box(".deck-bar-stats-slot .deck-stats-trigger"),
      };
    });
  const expectPanelLayout = async () => {
    await expect(compact).toHaveClass(/is-visible/);
    await expect(stats).toBeVisible();
    await expect
      .poll(async () => {
        const geometry = await read();
        return Math.abs(geometry.toolbar.top - geometry.bar.bottom);
      })
      .toBeLessThanOrEqual(1);
    const geometry = await read();
    expect(Math.abs(geometry.toolbar.top - geometry.bar.bottom)).toBeLessThanOrEqual(1);
    expect(geometry.stats.left).toBeGreaterThanOrEqual(geometry.collection.right - 1);
    expect(Math.abs(geometry.stats.top - geometry.collection.top)).toBeLessThanOrEqual(1);
  };

  // Collection mode open, compact line showing.
  await collection.click();
  await expect(collection).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("#deck-collection-panel")).toBeVisible();
  await page.evaluate(() => window.scrollTo({ top: document.body.scrollHeight, behavior: "instant" }));
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
  await expectPanelLayout();

  // Pinned stats open, compact line showing.
  await collection.click();
  await expect(collection).toHaveAttribute("aria-pressed", "false");
  await expect(page.locator("#deck-collection-panel")).toHaveCount(0);
  await expect(stats).toBeVisible();
  await stats.click();
  await expect(page.locator(".deck-stats-pinned")).toBeVisible();
  await expect(stats).toHaveAttribute("aria-controls", "deck-stats-pinned");
  await page.evaluate(() => window.scrollTo({ top: document.body.scrollHeight, behavior: "instant" }));
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
  await expectPanelLayout();
});
