import { expect, type Page, test } from "@playwright/test";
import { seedDeck } from "./build-seed.js";

async function openStacks(page: Page, title: string, cards: number, long: boolean) {
  const { deckId } = await seedDeck(page, title, cards, long);
  await page.goto(`/#decks/${deckId}`);
  await page.getByRole("button", { name: "Build mode", exact: true }).click();
  await page.getByRole("combobox", { name: "View", exact: true }).selectOption("stacks");
  // Build Stacks has no board sections: the Mainboard region is the whole flow, with Sideboard and the other boards as nested regions.
  return page.getByRole("region", { name: "Mainboard", exact: true });
}

test("stack type title sits above all columns and card art lines up with it @mobile", async ({ page }, testInfo) => {
  const mobile = testInfo.project.name === "chromium-mobile";
  await page.setViewportSize(mobile ? { width: 390, height: 844 } : { width: 1280, height: 800 });
  const mainboard = await openStacks(page, `Stack title ${testInfo.project.name}`, 101, true);
  const type = mainboard.locator(".build-type:not([role=region])");
  await expect(type).toHaveCount(1);
  const title = (await type.locator("> h3, > h4").boundingBox())!;
  const columns = await type.locator(".build-group").all();
  expect(columns).toHaveLength(4);
  const tops: number[] = [];
  for (const column of columns) {
    const box = (await column.boundingBox())!;
    tops.push(box.y);
    expect(box.y).toBeGreaterThanOrEqual(title.y + title.height - 0.5);
    const art = (await column.locator(".card-stack-face").first().boundingBox())!;
    expect(art.y).toBeGreaterThanOrEqual(title.y + title.height - 0.5);
  }
  const firstArt = (await columns[0]!.locator(".card-stack-face").first().boundingBox())!;
  expect(firstArt.x).toBeCloseTo(title.x, 0);
  if (!mobile) {
    expect(new Set(tops.map((top) => Math.round(top))).size).toBe(1);
    for (const column of columns) {
      const art = (await column.locator(".card-stack-face").first().boundingBox())!;
      expect(art.x).toBeCloseTo((await column.boundingBox())!.x, 0);
    }
  }
});

test("a one-card stack type is a one-column block with its title on top", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const mainboard = await openStacks(page, `Stack title one ${testInfo.project.name}`, 1, false);
  const type = mainboard.locator(".build-type:not([role=region])");
  await expect(type.locator(".build-group")).toHaveCount(1);
  const title = (await type.locator("> h3, > h4").boundingBox())!;
  const art = (await type.locator(".card-stack-face").first().boundingBox())!;
  expect(art.y).toBeGreaterThanOrEqual(title.y + title.height - 0.5);
  expect(art.x).toBeCloseTo(title.x, 0);
});

test("Commander is the leftmost Stacks column, next to the first type column @mobile", async ({ page }, testInfo) => {
  const mobile = testInfo.project.name === "chromium-mobile";
  await page.setViewportSize(mobile ? { width: 390, height: 844 } : { width: 1280, height: 800 });
  const { deckId, originalVersionId } = await seedDeck(page, `Stack commander ${testInfo.project.name}`, 3, false);
  const health = await (await page.request.get("/api/health")).json();
  const headers = { Origin: "http://127.0.0.1:4311", "x-mtg-tool-write-token": health.writeToken };
  const current = await (await page.request.get(`/api/decks/${deckId}`)).json();
  const document = current.document;
  expect(document.version.versionId).not.toBe(originalVersionId);
  document.version.entries[0].board = "commander";
  document.version.entries[0].quantity = 1;
  const saved = await page.request.post(`/api/decks/${deckId}/versions`, {
    headers,
    data: {
      expectedActiveVersionId: document.version.versionId,
      expectedCatalogReview: current.catalogReview,
      document,
    },
  });
  expect(saved.ok(), await saved.text()).toBe(true);
  await page.goto(`/#decks/${deckId}`);
  await page.getByRole("button", { name: "Build mode", exact: true }).click();
  await page.getByRole("combobox", { name: "View", exact: true }).selectOption("stacks");
  const types = page.getByRole("region", { name: "Mainboard", exact: true }).locator(".build-groups > .build-type");
  await expect(types.first().locator("> h3")).toContainText("Commander");
  const first = (await types.nth(0).boundingBox())!;
  const second = (await types.nth(1).boundingBox())!;
  if (!mobile) {
    expect(second.x).toBeGreaterThan(first.x);
    expect(second.x - (first.x + first.width)).toBeLessThanOrEqual(10.5);
  } else {
    // Wrapped narrow layout: the Commander block is still the first in reading order and leftmost.
    expect(second.x + second.y / 1e6).toBeGreaterThanOrEqual(first.x);
  }
});

test("hovering a stacked card opens its full face in place, below cards detach, leaving collapses (#1169)", async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== "chromium-desktop", "hover separation is a desktop-pointer behaviour");
  await page.setViewportSize({ width: 1280, height: 800 });
  const mainboard = await openStacks(page, `Stack open ${testInfo.project.name}`, 30, true);
  const cards = mainboard.locator(".build-group").first().locator(".card-stack-card");
  const [card, next] = [cards.nth(2), cards.nth(3)];
  const face = card.locator(".card-stack-face");
  const strip = (await card.boundingBox())!;
  const nextAtRest = (await next.boundingBox())!;
  await card.hover();
  // Archidekt sweep (#1185): the strip never resizes; the full face shows and every later card slides down together
  // (0.2s delay + 0.3s) by one face height less the strip, plus a 15px gap.
  await expect
    .poll(async () => (await next.boundingBox())!.y, { timeout: 3000 })
    .toBeCloseTo(nextAtRest.y + (strip.width * 7) / 5 - strip.height + 15, 0);
  expect((await card.boundingBox())!.height).toBeCloseTo(strip.height, 0);
  expect((await face.boundingBox())!.height).toBeCloseTo((strip.width * 7) / 5, 0);
  // The pointer sits on the opened card's face, so moving down it never switches cards.
  await page.mouse.move(strip.x + strip.width / 2, strip.y + strip.height * 3);
  expect((await next.boundingBox())!.y).toBeCloseTo(nextAtRest.y + (strip.width * 7) / 5 - strip.height + 15, 0);
  await page.mouse.move(0, 0);
  await expect.poll(async () => (await next.boundingBox())!.y, { timeout: 3000 }).toBeCloseTo(nextAtRest.y, 0);
});

test("a sliding card stays under the card in front of it, before and during the slide (#1304)", async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== "chromium-desktop", "hover reveal is a desktop-pointer behaviour");
  await page.setViewportSize({ width: 1280, height: 1100 });
  const mainboard = await openStacks(page, `Stack z-order ${testInfo.project.name}`, 4, false);
  const group = mainboard.locator(".build-group").first();
  const items = group.locator(".card-stack-item");
  const cards = group.locator(".card-stack-card");
  const zIndexes = () => items.evaluateAll((els) => els.map((el) => Number(getComputedStyle(el).zIndex)));
  await expect(items).toHaveCount(4);
  // Stack order is fixed and is DOM order: the last card is in front.
  expect(await zIndexes()).toEqual([1, 2, 3, 4]);

  // Hover B (second): C (third) slides down to reveal B and must stay behind D (fourth).
  const cAtRest = (await items.nth(2).boundingBox())!;
  await cards.nth(1).hover();
  // Sample inside the page so the 0.2 s delay + 0.3 s slide cannot slip between test-runner round trips.
  const firstSlide = await items.evaluateAll(async (els) => {
    const [b, c, d] = [els[1]!, els[2]!, els[3]!];
    const start = c.getBoundingClientRect().y;
    const zs = new Set<string>();
    const ys: number[] = [];
    const until = performance.now() + 1200;
    while (performance.now() < until) {
      for (const el of [b, c, d]) zs.add(getComputedStyle(el).zIndex);
      ys.push(c.getBoundingClientRect().y);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const end = Math.max(...ys);
    return { zs: [...zs], moved: end - start, mid: ys.some((y) => y > start + 1 && y < end - 1) };
  });
  expect(firstSlide.zs.sort()).toEqual(["2", "3", "4"]);
  expect(firstSlide.moved).toBeGreaterThan(50);
  expect(firstSlide.mid).toBe(true);
  expect(await zIndexes()).toEqual([1, 2, 3, 4]);
  // C's full face covers D's strip while it passes; the fixed order still puts D in front.
  const cFace = (await items.nth(2).locator(".card-stack-face").boundingBox())!;
  const dOpen = (await items.nth(3).boundingBox())!;
  expect(cFace.y + cFace.height).toBeGreaterThan(dOpen.y + 20);
  expect(dOpen.y).toBeGreaterThan(cAtRest.y + 50);

  // Hover C then return to B: C is the card being left and slides down; it still stays behind D.
  await cards.nth(2).hover();
  await page.waitForTimeout(500);
  const cBeforeSwitch = (await items.nth(2).boundingBox())!;
  await cards.nth(1).hover();
  const secondSlide = await items.evaluateAll(async (els) => {
    const [b, c, d] = [els[1]!, els[2]!, els[3]!];
    const start = c.getBoundingClientRect().y;
    const zs = new Set<string>();
    const ys: number[] = [];
    const until = performance.now() + 1200;
    while (performance.now() < until) {
      for (const el of [b, c, d]) zs.add(getComputedStyle(el).zIndex);
      ys.push(c.getBoundingClientRect().y);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return { zs: [...zs], moved: Math.max(...ys) - start };
  });
  expect(secondSlide.zs.sort()).toEqual(["2", "3", "4"]);
  expect(secondSlide.moved).toBeGreaterThan(50);
  expect(await zIndexes()).toEqual([1, 2, 3, 4]);
  expect((await items.nth(2).boundingBox())!.y).toBeGreaterThan(cBeforeSwitch.y + 50);
});

test("first, last and single-card stacks hover without breaking the order (#1304)", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "chromium-desktop", "hover reveal is a desktop-pointer behaviour");
  await page.setViewportSize({ width: 1280, height: 1100 });
  const mainboard = await openStacks(page, `Stack z edges ${testInfo.project.name}`, 4, false);
  const items = mainboard.locator(".build-group").first().locator(".card-stack-item");
  const cards = mainboard.locator(".build-group").first().locator(".card-stack-card");
  const zIndexes = () => items.evaluateAll((els) => els.map((el) => Number(getComputedStyle(el).zIndex)));
  await expect(items).toHaveCount(4);
  await cards.first().hover();
  expect(await zIndexes()).toEqual([1, 2, 3, 4]);
  await expect(items.first()).toHaveAttribute("data-open", "true");
  await cards.last().hover();
  expect(await zIndexes()).toEqual([1, 2, 3, 4]);
  await expect(items.last()).toHaveAttribute("data-open", "true");

  const single = await openStacks(page, `Stack z single ${testInfo.project.name}`, 1, false);
  const singleItems = single.locator(".card-stack-item");
  await expect(singleItems).toHaveCount(1);
  expect(await singleItems.evaluateAll((els) => els.map((el) => Number(getComputedStyle(el).zIndex)))).toEqual([1]);
  const before = (await singleItems.boundingBox())!;
  await single.locator(".card-stack-card").hover();
  await expect(singleItems).toHaveAttribute("data-open", "true");
  expect((await singleItems.boundingBox())!.y).toBeCloseTo(before.y, 0);
});

test("clicking the centre of a revealed non-last face reaches its card button, so details open (#1214)", async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== "chromium-desktop", "hover reveal is a desktop-pointer behaviour");
  await page.setViewportSize({ width: 1280, height: 800 });
  const mainboard = await openStacks(page, `Stack face click ${testInfo.project.name}`, 30, true);
  const cards = mainboard.locator(".build-group").first().locator(".card-stack-card");
  const card = cards.nth(2);
  const strip = (await card.boundingBox())!;
  const nextAtRest = (await cards.nth(3).boundingBox())!;
  await card.hover();
  await expect
    .poll(async () => (await cards.nth(3).boundingBox())!.y, { timeout: 3000 })
    .toBeCloseTo(nextAtRest.y + (strip.width * 7) / 5 - strip.height + 15, 0);
  // The face centre sits well below the 1/7 name strip, where the click used to fall through.
  const face = (await card.locator(".card-stack-face").boundingBox())!;
  expect(face.y + face.height / 2).toBeGreaterThan(strip.y + strip.height);
  // The long fixture's unresolved cards have no details to open, so assert the click reaches the card button itself.
  await card.evaluate((button) => {
    (window as Window & { faceClicks?: number }).faceClicks = 0;
    button.addEventListener("click", () => ((window as Window & { faceClicks?: number }).faceClicks! += 1));
  });
  await page.mouse.click(face.x + face.width / 2, face.y + face.height / 2);
  expect(await page.evaluate(() => (window as Window & { faceClicks?: number }).faceClicks)).toBe(1);
});
