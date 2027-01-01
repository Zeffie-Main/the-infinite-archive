import { expect, type Page, test } from "@playwright/test";

type BuildState = "current" | "build-and-restart-pending" | "restart-pending";
type Box = { x: number; y: number; width: number; height: number };

async function box(page: Page, selector: string) {
  const value = await page.locator(selector).boundingBox();
  expect(value, selector).not.toBeNull();
  return value as Box;
}

async function bannerBoxes(page: Page) {
  return {
    banner: await box(page, ".topbar"),
    brand: await box(page, ".topbar .brand"),
    nav: await box(page, ".topbar nav"),
    settings: await box(page, ".maintenance-gear-button"),
  };
}

async function expectNoticeBeforeCatalogStatus(page: Page) {
  const notice = page.locator(".build-notice");
  await expect(notice).toBeVisible();
  await expect(page.getByRole("status").filter({ hasText: "Build and restart pending" })).toHaveCount(1);
  // The conditional live status is the catalog state's immediate previous sibling
  // inside the right-hand actions row, not a second centered banner row.
  expect(
    await notice.evaluate((element) => ({
      inActions: element.parentElement?.classList.contains("topbar-actions"),
      beforeService: element.nextElementSibling?.classList.contains("service-state"),
    })),
  ).toEqual({ inActions: true, beforeService: true });
}

function expectBox(actual: Box, expected: Box) {
  expect(actual.x).toBeCloseTo(expected.x, 0);
  expect(actual.y).toBeCloseTo(expected.y, 0);
  expect(actual.width).toBeCloseTo(expected.width, 0);
  expect(actual.height).toBeCloseTo(expected.height, 0);
}

const centered = (value: Box) => value.y + value.height / 2;

test("build status is quiet when current and updates on every tab and on focus", async ({ page }) => {
  let state: BuildState = "build-and-restart-pending";
  await page.route("**/api/build-status", (route) => route.fulfill({ json: { state } }));
  await page.goto("/#cards");
  const notice = page.locator(".build-notice");

  await expect(notice).toHaveText("Build and restart pending");
  await expect(notice).toHaveAttribute("data-build-state", "build-and-restart-pending");
  // The shared shell shows exactly one notice, wherever the user is.
  await expect(page.getByRole("status").filter({ hasText: "Build and restart pending" })).toHaveCount(1);
  await expectNoticeBeforeCatalogStatus(page);

  const nav = page.locator(".topbar nav");
  for (const name of ["Collections", "Decks", "Wishlist", "Cards"]) {
    await nav.getByRole("link", { name, exact: true }).click();
    await expect(notice).toHaveText("Build and restart pending");
  }

  // A build finishing while the app is open changes the wording on focus.
  state = "restart-pending";
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(notice).toHaveText("Restart pending");
  await expect(notice).toHaveAttribute("data-build-state", "restart-pending");
  expect(await notice.evaluate((element) => element.nextElementSibling?.classList.contains("service-state"))).toBe(
    true,
  );

  // Once the running build matches the source, the normal top bar returns.
  state = "current";
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(notice).toHaveCount(0);
  // #980 keeps the pre-recolour catalog-dot green from before #975.
  const catalogDot = page.locator(".service-state--available span");
  expect(await catalogDot.evaluate((element) => getComputedStyle(element).backgroundColor)).toBe("rgb(112, 195, 148)");
  expect(await catalogDot.evaluate((element) => getComputedStyle(element).boxShadow)).toContain(
    "rgba(112, 195, 148, 0.1)",
  );

  // A failed status read stays quiet rather than leaving a stale notice.
  await page.unroute("**/api/build-status");
  await page.route("**/api/build-status", (route) => route.fulfill({ status: 500, body: "unavailable" }));
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(notice).toHaveCount(0);
});

test("pending build status joins the right actions row without moving the banner anchors @mobile", async ({ page }) => {
  let state: BuildState = "current";
  await page.route("**/api/build-status", (route) => route.fulfill({ json: { state } }));
  await page.goto("/#decks");

  const viewports = [
    { name: "desktop", width: 1280, height: 720, anchors: true },
    { name: "short desktop", width: 1024, height: 600, anchors: true },
    { name: "390px", width: 390, height: 844, anchors: true },
    { name: "compact", width: 320, height: 568, anchors: true },
    // Just above the two-row phone layout: both labels wrap hard, and only the
    // nav re-centers inside the existing middle column.
    { name: "tight compact", width: 561, height: 700, anchors: false },
  ];

  for (const viewport of viewports) {
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    state = "current";
    await page.reload();
    await expect(page.locator(".build-notice")).toHaveCount(0);
    const current = await bannerBoxes(page);

    state = "build-and-restart-pending";
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    const notice = page.locator(".build-notice");
    await expect(notice).toHaveText("Build and restart pending");
    await expectNoticeBeforeCatalogStatus(page);
    const pending = await bannerBoxes(page);

    // The banner keeps its height and the brand/gear anchors stay put.
    expectBox(pending.banner, current.banner);
    expectBox(pending.brand, current.brand);
    expectBox(pending.settings, current.settings);
    if (viewport.anchors) expectBox(pending.nav, current.nav);

    // The settings button keeps its right edge and vertical baseline while
    // the two labels share the existing space.
    expect(pending.settings.x + pending.settings.width).toBeCloseTo(current.settings.x + current.settings.width, 0);
    expect(centered(pending.settings)).toBeCloseTo(centered(current.settings), 0);

    const noticeBox = await box(page, ".build-notice");
    expect(noticeBox.x).toBeGreaterThanOrEqual(0);
    expect(noticeBox.x + noticeBox.width).toBeLessThanOrEqual(viewport.width);
    expect(noticeBox.y).toBeGreaterThanOrEqual(pending.banner.y);
    expect(noticeBox.y + noticeBox.height).toBeLessThanOrEqual(pending.banner.y + pending.banner.height);
    expect(centered(noticeBox)).toBeCloseTo(centered(pending.settings), 0);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth),
    ).toBe(true);
  }
});
