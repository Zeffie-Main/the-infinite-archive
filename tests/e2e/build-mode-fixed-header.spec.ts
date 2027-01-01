import { randomUUID } from "node:crypto";
import { expect, type Page, test } from "@playwright/test";
import { seedDeck } from "./build-seed.js";
import { openDeckRows } from "./deck-actions-helpers.js";

async function seedEmptyDeck(page: Page) {
  const health = await (await page.request.get("/api/health")).json();
  const created = await page.request.post("/api/decks", {
    headers: { Origin: "http://127.0.0.1:4311", "x-mtg-tool-write-token": health.writeToken },
    data: { title: `Fixed header ${randomUUID()}` },
  });
  expect(created.ok(), await created.text()).toBe(true);
  return (await created.json()).document.deckId as string;
}

const buildToggle = (page: Page) => page.getByRole("button", { name: "Build mode", exact: true });
const box = async (locator: ReturnType<Page["locator"]>) => {
  const b = await locator.boundingBox();
  if (!b) throw new Error("element has no box");
  return b;
};
const topBoxes = async (page: Page) => ({
  heading: await box(page.locator(".decks-heading")),
  search: await box(page.locator(".deck-construction-controls, .build-bar").first()),
  toggle: await box(buildToggle(page)),
  dots: await box(page.getByRole("button", { name: "Deck actions", exact: true })),
});

for (const width of [1280, 1920]) {
  test(`Build mode keeps the header, search row and Build toggle fixed at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`/#decks/${await seedEmptyDeck(page)}`);
    await expect(buildToggle(page)).toBeVisible();
    const off = await topBoxes(page);
    const inset = await page
      .locator(".deck-construction-controls")
      .evaluate((element) => parseFloat(getComputedStyle(element).paddingTop));
    await buildToggle(page).click();
    await expect(buildToggle(page)).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator(".build-bar")).toBeVisible();
    const on = await topBoxes(page);
    expect(on.heading).toEqual(off.heading);
    expect(on.toggle).toEqual(off.toggle);
    expect(on.dots).toEqual(off.dots);
    expect(on.search.x).toBe(off.search.x);
    expect(on.search.width).toBe(off.search.width);
    // The saved-deck bar's box starts one opaque inset higher; its content row stays where Build puts it.
    expect(on.search.y).toBe(off.search.y + inset);
    // The "?" moved to the Build bar; the header keeps only its own three controls.
    await expect(page.locator(".build-bar").getByRole("button", { name: "Keyboard shortcuts" })).toBeVisible();
    await expect(page.locator(".decks-actions").getByRole("button", { name: "Keyboard shortcuts" })).toHaveCount(0);
    // The card canvas starts on the search row's edge, or further out when the page is wider than the row.
    const canvas = await box(page.locator(".build-slot--canvas"));
    if (width === 1920) expect(canvas.x).toBeLessThan(off.search.x);
    else expect(canvas.x).toBe(off.search.x);
  });
}

test("Build mode does not overflow at 1000px and the toggle stays reachable @mobile", async ({ page }, testInfo) => {
  if (testInfo.project.name !== "chromium-mobile") await page.setViewportSize({ width: 1000, height: 800 });
  await page.goto(`/#decks/${await seedEmptyDeck(page)}`);
  await buildToggle(page).click();
  await expect(buildToggle(page)).toHaveAttribute("aria-pressed", "true");
  await expect(buildToggle(page)).toBeInViewport();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test("Build mode keeps the card preview below the measured Cards/Stats bar @mobile", async ({ page }, testInfo) => {
  const mobile = testInfo.project.name === "chromium-mobile";
  await page.setViewportSize(mobile ? { width: 390, height: 800 } : { width: 1280, height: 900 });
  const { deckId } = await seedDeck(page, `Preview offset ${randomUUID()}`, 40, true);
  await page.goto(`/#decks/${deckId}`);
  await expect(buildToggle(page)).toBeVisible();
  await buildToggle(page).click();
  await page.getByRole("combobox", { name: "View", exact: true }).selectOption("list");
  await expect(page.locator(".build-bar")).toBeVisible();
  if (mobile) {
    // The preview rail is desktop-only, so a phone has no box that could overlap the bar.
    await expect(page.locator(".deck-list-preview")).toBeHidden();
    return;
  }
  const metrics = () =>
    page.evaluate(() => {
      const bar = document.querySelector<HTMLElement>(".build-tabs");
      const anchor = document.querySelector<HTMLElement>(".deck-list-preview-anchor");
      if (!bar || !anchor) throw new Error("missing sticky bar or preview");
      const name = bar.querySelector<HTMLElement>(".build-tabs-deck-name");
      const details = bar.querySelector<HTMLElement>(".build-tabs-details");
      const nameBox = name?.getBoundingClientRect();
      const detailsBox = details?.getBoundingClientRect();
      return {
        barTop: bar.getBoundingClientRect().top,
        barBottom: bar.getBoundingClientRect().bottom,
        barHeight: bar.offsetHeight,
        previewTop: anchor.getBoundingClientRect().top,
        published: Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--deck-bar-height")),
        stickyTop: Number.parseFloat(getComputedStyle(anchor).top),
        compactVisible: name?.classList.contains("is-visible") ?? false,
        nameLeft: nameBox?.left,
        nameWidth: nameBox?.width,
        nameOpacity: name ? getComputedStyle(name).opacity : null,
        detailsLeft: detailsBox?.left,
        detailsWidth: detailsBox?.width,
        detailsOpacity: details ? getComputedStyle(details).opacity : null,
        scrollY: window.scrollY,
      };
    });
  // At page top the compact name is hidden and the preview keeps its flow position below the bar.
  const atTop = await metrics();
  expect(atTop.compactVisible).toBe(false);
  expect(atTop.nameOpacity).toBe("0");
  expect(atTop.detailsOpacity).toBe("0");
  expect(atTop.previewTop).toBeGreaterThanOrEqual(atTop.barBottom);
  await page.evaluate(() => window.scrollTo(0, 1200));
  await expect.poll(async () => (await metrics()).compactVisible).toBe(true);
  await expect
    .poll(() => page.locator(".build-tabs-deck-name").evaluate((element) => getComputedStyle(element).opacity))
    .toBe("1");
  await expect
    .poll(() => page.locator(".build-tabs-details").evaluate((element) => getComputedStyle(element).opacity))
    .toBe("1");
  const scrolled = await metrics();
  expect(scrolled.scrollY).toBeGreaterThan(0);
  // The fade reserves its space: the bar height and both child boxes stay identical.
  expect(scrolled.barHeight).toBe(atTop.barHeight);
  expect(scrolled.nameLeft).toBe(atTop.nameLeft);
  expect(scrolled.nameWidth).toBe(atTop.nameWidth);
  expect(scrolled.detailsLeft).toBe(atTop.detailsLeft);
  expect(scrolled.detailsWidth).toBe(atTop.detailsWidth);
  expect(scrolled.nameOpacity).toBe("1");
  expect(scrolled.detailsOpacity).toBe("1");
  // The published bar height is the real tab row, and the preview pins one gap under it.
  expect(scrolled.published).toBe(scrolled.barHeight);
  expect(scrolled.previewTop).toBeGreaterThanOrEqual(scrolled.barBottom);
  expect(Math.abs(scrolled.stickyTop - (scrolled.barBottom + 8))).toBeLessThanOrEqual(1);
  // Showing the compact name changes nothing about where the preview pins.
  expect(atTop.stickyTop).toBe(scrolled.stickyTop);
  // A narrower desktop keeps the bar measured and the preview clear of it.
  await page.setViewportSize({ width: 1000, height: 900 });
  await page.evaluate(() => window.scrollTo(0, 2000));
  await expect.poll(async () => (await metrics()).compactVisible).toBe(true);
  const narrow = await metrics();
  expect(narrow.published).toBe(narrow.barHeight);
  expect(narrow.previewTop).toBeGreaterThanOrEqual(narrow.barBottom);
  // The end of the list pushes the preview up: it passes under the bar, never over it.
  const underBar = await page.evaluate(() => {
    const bar = document.querySelector<HTMLElement>(".build-tabs");
    const anchor = document.querySelector<HTMLElement>(".deck-list-preview-anchor");
    if (!bar || !anchor?.parentElement) throw new Error("missing sticky bar or preview");
    const listEnd = anchor.parentElement.getBoundingClientRect().bottom;
    window.scrollBy({ top: listEnd - bar.getBoundingClientRect().bottom - 60, behavior: "instant" });
    const barBottom = bar.getBoundingClientRect().bottom;
    const box = anchor.getBoundingClientRect();
    const top = document.elementFromPoint(box.left + box.width / 2, barBottom - 4);
    return { overlap: barBottom - box.top, barOnTop: bar.contains(top) };
  });
  expect(underBar.overlap).toBeGreaterThan(4);
  expect(underBar.barOnTop).toBe(true);
  // Returning to the top restores the preview's flow position.
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.evaluate(() => window.scrollTo(0, 0));
  await expect.poll(async () => (await metrics()).compactVisible).toBe(false);
  const backAtTop = await metrics();
  expect(Math.abs(backAtTop.previewTop - atTop.previewTop)).toBeLessThanOrEqual(1);
});

test("saved deck keeps the opaque gap under the top bar while scrolling @mobile", async ({ page }, testInfo) => {
  if (testInfo.project.name !== "chromium-mobile") await page.setViewportSize({ width: 1280, height: 900 });
  const health = await (await page.request.get("/api/health")).json();
  const headers = { Origin: "http://127.0.0.1:4311", "x-mtg-tool-write-token": health.writeToken };
  const deckId = await seedEmptyDeck(page);
  const saved = await (await page.request.get(`/api/decks/${deckId}`)).json();
  const response = await page.request.post(`/api/decks/${deckId}/versions`, {
    headers,
    data: {
      expectedActiveVersionId: saved.document.version.versionId,
      expectedCatalogReview: saved.catalogReview,
      document: {
        ...saved.document,
        version: {
          ...saved.document.version,
          entries: Array.from({ length: 40 }, (_, index) => ({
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
      },
    },
  });
  expect(response.ok(), await response.text()).toBe(true);
  await page.goto(`/#decks/${deckId}`);
  await openDeckRows(page);
  const bar = page.locator(".deck-construction-controls");
  const topbar = page.locator(".topbar");
  await expect(bar).toBeVisible();
  const before = await bar.locator(":scope > *").first().boundingBox();
  expect(before).not.toBeNull();
  const topBarHeight = await bar.evaluate((element) => (element as HTMLElement).offsetHeight);
  const listFlow = () =>
    page.evaluate(() => {
      const list = document.querySelector<HTMLElement>(".deck-list-workspace")!;
      const rect = list.getBoundingClientRect();
      return { x: rect.x, width: rect.width, height: rect.height, docTop: rect.top + window.scrollY };
    });
  const topList = await listFlow();
  const registerTop = await bar.locator(".deck-collection-toggle").boundingBox();
  expect(registerTop).not.toBeNull();
  await page.evaluate(() => window.scrollTo({ top: 1500, behavior: "instant" }));
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
  await expect(bar.locator(".deck-bar-summary")).toHaveClass(/is-visible/);
  await expect
    .poll(() => page.locator(".deck-bar-summary").evaluate((element) => getComputedStyle(element).opacity))
    .toBe("1");
  expect(await bar.evaluate((element) => (element as HTMLElement).offsetHeight)).toBe(topBarHeight);
  const shownList = await listFlow();
  expect(shownList.x).toBe(topList.x);
  expect(shownList.width).toBe(topList.width);
  expect(shownList.height).toBe(topList.height);
  expect(Math.abs(shownList.docTop - topList.docTop)).toBeLessThanOrEqual(1);
  const registerShown = await bar.locator(".deck-collection-toggle").boundingBox();
  expect(registerShown).not.toBeNull();
  expect(registerShown!.x).toBeLessThan(registerTop!.x);
  expect(registerShown!.width).toBe(registerTop!.width);
  const statsShown = await bar.locator(".deck-bar-stats-slot .deck-stats-trigger").boundingBox();
  expect(statsShown).not.toBeNull();
  expect(statsShown!.x).toBeGreaterThanOrEqual(registerShown!.x + registerShown!.width - 1);
  expect(Math.abs(statsShown!.y - registerShown!.y)).toBeLessThanOrEqual(1);
  await expect
    .poll(async () => {
      const measured = await bar.evaluate((element) => (element as HTMLElement).offsetHeight);
      const published = await page.evaluate(() =>
        parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--deck-bar-height")),
      );
      return published - measured;
    })
    .toBe(0);
  const barBox = await box(bar);
  const topBox = await box(topbar);
  const content = await box(bar.locator(":scope > *").first());
  // The opaque inset is the measured gap under the header line, so the stuck gap matches the resting one.
  const gap = await bar.evaluate((element) => parseFloat(getComputedStyle(element).paddingTop));
  expect(gap).toBeGreaterThan(0);
  expect(Math.abs(content.y - (topBox.y + topBox.height) - gap)).toBeLessThanOrEqual(1);
  expect(Math.abs(barBox.y - (topBox.y + topBox.height))).toBeLessThanOrEqual(1);
  expect(await bar.evaluate((element) => getComputedStyle(element).backgroundColor)).toBe("rgb(21, 21, 21)");
  expect(
    await page.evaluate(() =>
      parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--deck-bar-height")),
    ),
  ).toBe(Math.round(barBox.height));
  if (testInfo.project.name !== "chromium-mobile") {
    const preview = await box(page.locator(".deck-list-preview-anchor"));
    expect(preview.y).toBeGreaterThanOrEqual(barBox.y + barBox.height);
  }
});
