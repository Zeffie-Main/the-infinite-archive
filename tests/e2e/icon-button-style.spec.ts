import { randomUUID } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { openDeckRows } from "./deck-actions-helpers.js";

const origin = "http://127.0.0.1:4311";

async function seedDeck(page: Page, title: string) {
  const health = await (await page.request.get("/api/health")).json();
  const headers = { Origin: origin, "x-mtg-tool-write-token": health.writeToken };
  const created = await page.request.post("/api/decks", { headers, data: { title } });
  expect(created.ok(), await created.text()).toBe(true);
  const saved = await created.json();
  const document = {
    ...saved.document,
    version: {
      ...saved.document.version,
      entries: Array.from({ length: 6 }, (_, index) => ({
        entryId: randomUUID(),
        name: `Icon fixture ${index}`,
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

type TriggerStyle = {
  background: string;
  borderWidth: number;
  color: string;
  width: number;
  height: number;
};

function readStyle(button: Locator): Promise<TriggerStyle> {
  return button.evaluate((element) => {
    const style = getComputedStyle(element);
    const box = element.getBoundingClientRect();
    return {
      background: style.backgroundColor,
      borderWidth: Number.parseFloat(style.borderTopWidth),
      color: style.color,
      width: box.width,
      height: box.height,
    };
  });
}

/** No box in any state; the Collections-tab yellow on hover; a 32 px or larger target. */
async function expectIconButton(button: Locator, yellow: string) {
  const rest = await readStyle(button);
  expect(rest.background).toBe("rgba(0, 0, 0, 0)");
  expect(rest.borderWidth).toBe(0);
  expect(rest.width).toBeGreaterThanOrEqual(32);
  expect(rest.height).toBeGreaterThanOrEqual(32);

  await button.hover();
  await expect.poll(async () => (await readStyle(button)).color).toBe(yellow);
  const hovered = await readStyle(button);
  expect(hovered.background).toBe("rgba(0, 0, 0, 0)");
  expect(hovered.borderWidth).toBe(0);
}

async function expectFocusRing(button: Locator, yellow: string) {
  expect(await button.evaluate((element) => element.matches(":focus-visible"))).toBe(true);
  const outline = await button.evaluate((element) => {
    const style = getComputedStyle(element);
    return {
      style: style.outlineStyle,
      width: Number.parseFloat(style.outlineWidth),
      color: style.outlineColor,
    };
  });
  expect(outline.style).toBe("solid");
  expect(outline.width).toBeGreaterThanOrEqual(2);
  expect(outline.color).toBe(yellow);
}

test("Deck icon button style: background-free with the Collections-tab yellow hover", async ({ page }, testInfo) => {
  test.setTimeout(90000);

  // The Collections-tab ⋮ is the reference style, and #497 must leave it unchanged.
  await page.route(
    (url) => url.pathname === "/api/collection/named/collections",
    (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          state: "available",
          collections: [
            {
              collectionId: "11111111-1111-4111-8111-111111111111",
              displayName: "Reference binder",
              accentColor: null,
              coverImage: null,
              kind: "manual",
              activeSnapshotId: null,
              totalLots: 0,
              totalQuantity: 0,
              currentValue: { state: "unknown", reason: "no-price", pricedLots: 0, pricedQuantity: 0 },
            },
          ],
        }),
      }),
  );
  await page.route(
    (url) => url.pathname === "/api/physical/locations",
    (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ state: "unavailable", reason: "catalog-reader-required" }),
      }),
  );
  await page.goto("/#collection");
  const reference = page.locator(".binder-box-menu__trigger").first();
  await expect(reference).toBeVisible();
  const referenceRest = await readStyle(reference);
  expect(referenceRest).toMatchObject({
    background: "rgba(0, 0, 0, 0)",
    borderWidth: 0,
    color: "rgb(230, 223, 211)",
    width: 44,
    height: 44,
  });
  await reference.hover();
  await expect.poll(async () => (await readStyle(reference)).color).toBe("rgb(211, 169, 81)");
  const referenceHover = await readStyle(reference);
  expect(referenceHover.background).toBe("color(srgb 0.0588235 0.0588235 0.0588235 / 0.62)");
  expect([referenceHover.width, referenceHover.height]).toEqual([44, 44]);
  const yellow = referenceHover.color;

  const deckId = await seedDeck(page, `Icon buttons ${testInfo.project.name} ${Date.now().toString(36)}`);
  await page.goto(`/#decks/${deckId}`);
  await expect(page.locator(".deck-content")).toBeVisible();

  const deckBack = page.getByRole("button", { name: "Back to decks", exact: true });
  const stats = page.getByRole("button", { name: "Deck stats", exact: true });
  const actions = page.getByRole("button", { name: "Deck actions", exact: true });
  await expectIconButton(deckBack, yellow);
  await expectIconButton(stats, yellow);
  await expectIconButton(actions, yellow);

  // The menu-open and stats-pinned states keep the same box-free styling.
  await actions.click();
  const menu = page.getByRole("menu", { name: "Deck actions" });
  await expect(menu).toBeVisible();
  expect((await readStyle(actions)).background).toBe("rgba(0, 0, 0, 0)");
  await expect.poll(async () => (await readStyle(actions)).color).toBe(yellow);
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();

  await stats.click();
  await expect(stats).toHaveAttribute("aria-expanded", "true");
  expect((await readStyle(stats)).background).toBe("rgba(0, 0, 0, 0)");
  await expect.poll(async () => (await readStyle(stats)).color).toBe(yellow);
  await page.keyboard.press("Escape");
  await expect(stats).toHaveAttribute("aria-expanded", "false");

  // Keyboard focus keeps a visible ring, in the same yellow.
  await page.mouse.move(4, 4);
  await page.getByRole("button", { name: "Edit deck name" }).focus();
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: "Build mode", exact: true })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: "Playtest", exact: true })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(stats).toBeFocused();
  await expectFocusRing(stats, yellow);
  // Focusing the stats trigger previews its popover; close it so Tab reaches the menu.
  await page.keyboard.press("Escape");
  await page.keyboard.press("Tab");
  await expect(actions).toBeFocused();
  await expectFocusRing(actions, yellow);

  // The full-width List rows carry the set symbol; Build's Columns cards hide the
  // summary (and its 22 px set-icon wrap) by design.
  await openDeckRows(page);
  // #1000: the row symbol is the 20 px button icon in a 22 px wrap, clear of the
  // name; the Collection toggle keeps its 44 px target with a 2.5 stroke; the
  // mana-curve trigger takes the next size step above its #980 token.
  const statsBox = await stats.boundingBox();
  expect([statsBox!.width, statsBox!.height]).toEqual([48, 48]);
  const collection = page.getByRole("button", { name: "Collection", exact: true });
  await expect(collection).toBeVisible();
  expect(
    await collection.evaluate((element) => {
      const box = element.getBoundingClientRect();
      const icon = element.querySelector("svg");
      return {
        width: box.width,
        height: box.height,
        strokeWidth: icon ? getComputedStyle(icon).strokeWidth : null,
      };
    }),
  ).toEqual({ width: 44, height: 44, strokeWidth: "2.5px" });
  const symbolRow = page
    .locator(".deck-entry-row")
    .filter({ has: page.locator(".deck-set-icon-wrap, .deck-set-icon-fallback") })
    .first();
  await expect(symbolRow).toBeVisible();
  const [symbol, nameLeft] = await Promise.all([
    symbolRow
      .locator(".deck-set-icon-wrap, .deck-set-icon-fallback")
      .first()
      .evaluate((element) => {
        const box = element.getBoundingClientRect();
        const icon = element.querySelector(".set-icon");
        return {
          height: box.height,
          right: box.right,
          iconHeight: icon ? icon.getBoundingClientRect().height : null,
        };
      }),
    symbolRow
      .locator(".deck-entry-name")
      .first()
      .evaluate((element) => element.getBoundingClientRect().left),
  ]);
  expect(symbol.height).toBe(22);
  if (symbol.iconHeight !== null) expect(symbol.iconHeight).toBe(20);
  expect(symbol.right).toBeLessThanOrEqual(nameLeft);
  await page.getByRole("searchbox", { name: "Search cards to add" }).focus();
  await page.keyboard.press("Shift+Tab");
  await expect(deckBack).toBeFocused();
  await expectFocusRing(deckBack, yellow);

  expect(
    (await new AxeBuilder({ page }).include(".decks-screen--detail").analyze()).violations.filter(
      ({ impact }) => impact === "serious" || impact === "critical",
    ),
  ).toEqual([]);

  // The deck tile ⋮ stays the reference style: still paints its cover-scrim hover.
  await page.goto("/#decks");
  const tileMenu = page.locator(".deck-box-menu__trigger").first();
  await expect(tileMenu).toBeVisible();
  await tileMenu.hover();
  expect(await tileMenu.evaluate((element) => getComputedStyle(element).backgroundColor)).not.toBe("rgba(0, 0, 0, 0)");
});

test("Cards back arrow is background-free and shows its focus ring", async ({ page }) => {
  test.setTimeout(60000);
  await page.goto("/#cards");
  await page.locator("#catalog-search").fill("Fixture");
  await page.locator("#catalog-search").press("Enter");
  const back = page.getByRole("button", { name: "Back to all cards", exact: true });
  await expect(back).toBeVisible();
  await expectIconButton(back, "rgb(211, 169, 81)");
  // Shift+Tab reaches the arrow from the first tab button, so the ring is keyboard-born.
  await page.locator(".cards-screen .page-tabs button").first().focus();
  await page.keyboard.press("Shift+Tab");
  await expect(back).toBeFocused();
  await expectFocusRing(back, "rgb(211, 169, 81)");
  expect(
    (await new AxeBuilder({ page }).include(".cards-screen .search-panel").analyze()).violations.filter(
      ({ impact }) => impact === "serious" || impact === "critical",
    ),
  ).toEqual([]);
});
