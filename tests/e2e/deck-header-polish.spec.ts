import { randomUUID } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { openEditableList } from "./deck-actions-helpers.js";

const origin = "http://127.0.0.1:4311";
const artOracleId = "40000000-0000-4000-8000-000000000001";
const artPrintingId = "30000000-0000-4000-8000-000000000001";

type SeedEntry = {
  name: string;
  quantity: number;
  board: "commander" | "mainboard";
  oracleId: string;
  printingId: string;
};

async function seedDeck(page: Page, title: string, entries: SeedEntry[]) {
  const health = await (await page.request.get("/api/health")).json();
  const headers = { Origin: origin, "x-mtg-tool-write-token": health.writeToken };
  const created = await page.request.post("/api/decks", { headers, data: { title } });
  expect(created.ok(), await created.text()).toBe(true);
  const saved = await created.json();
  if (entries.length === 0) return saved.document.deckId as string;
  const document = {
    ...saved.document,
    version: {
      ...saved.document.version,
      entries: entries.map((entry) => ({
        entryId: randomUUID(),
        name: entry.name,
        board: entry.board,
        quantity: entry.quantity,
        identity: { state: "known", oracleId: entry.oracleId },
        printing: { state: "printing", printingId: entry.printingId, finish: { state: "exact", value: "nonfoil" } },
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

const scan = (page: Page) => new AxeBuilder({ page }).analyze();

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

// Deterministic offline view: only the isolated loopback app and its fixture API
// are reachable, so a remote mana symbol would fail instead of masking a missing bundle.
async function denyNonLoopbackTraffic(page: Page): Promise<string[]> {
  const denied: string[] = [];
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (LOOPBACK_HOSTS.has(url.hostname)) return route.continue();
    denied.push(url.href);
    return route.abort("failed");
  });
  return denied;
}

test("Deck header puts stats beside the vertical dots, shows average mana cost, and prompts for a commander @mobile", async ({
  page,
}, testInfo) => {
  const title = `Deck header ${testInfo.project.name} ${Date.now().toString(36)}`;
  const deckId = await seedDeck(page, title, [
    { name: "Fixture Art 01", quantity: 1, board: "mainboard", oracleId: artOracleId, printingId: artPrintingId },
  ]);
  const denied = await denyNonLoopbackTraffic(page);
  // The committed art fixture has no cmc or cost; supply the authored values only to this browser page.
  const factsPattern = /\/api\/decks\/[^/]+\/versions\/[^/]+\/facts$/;
  await page.route(factsPattern, async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as {
      facts?: Array<{ manaValue: { state: string; value?: number }; manaCost?: { state: string; value?: string } }>;
    };
    for (const fact of body.facts ?? []) {
      fact.manaValue = { state: "known", value: 2 };
      fact.manaCost = { state: "known", value: "{2}{W}{U}" };
    }
    await route.fulfill({ response, json: body });
  });
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    await page.goto(`/#decks/${deckId}`);
    await openEditableList(page);
    await expect(page.locator(".deck-content")).toBeVisible();
    await expect(page.getByRole("heading", { name: title, exact: true })).toBeVisible();

    const cost = page.locator(".deck-mana-cost").first();
    await expect(cost).toHaveAttribute(
      "aria-label",
      "Mana cost {2}{W}{U}: two generic mana; one white mana; one blue mana",
    );
    const symbols = cost.locator("img.mana-symbol");
    await expect(symbols).toHaveCount(3);
    for (let index = 0; index < 3; index += 1) {
      await expect(symbols.nth(index)).toHaveAttribute("src", /^\/assets\/mana\/symbols\/[A-Za-z0-9_.-]+\.svg$/);
      expect(
        await symbols.nth(index).evaluate((image: HTMLImageElement) => image.complete && image.naturalWidth > 0),
      ).toBe(true);
    }
    expect(denied.some((url) => url.includes("/assets/mana/symbols/"))).toBe(false);

    const stats = page.getByRole("button", { name: "Deck stats", exact: true });
    const dots = page.getByRole("button", { name: "Deck actions", exact: true });
    const choose = page.getByRole("button", { name: "Choose commander", exact: true });
    await expect(choose).toBeVisible();
    await expect(dots.locator(".ui-icon--button")).toHaveCount(1);
    const [statsBox, dotsBox] = [await stats.boundingBox(), await dots.boundingBox()];
    expect(statsBox).not.toBeNull();
    expect(dotsBox).not.toBeNull();
    expect(statsBox!.x).toBeLessThan(dotsBox!.x);
    expect(dotsBox!.x - (statsBox!.x + statsBox!.width)).toBeLessThan(8);
    // #980: the stats button and icon are clearly larger than the ⋮ button, centred on the same row.
    expect(statsBox!.width).toBeGreaterThan(dotsBox!.width);
    expect(statsBox!.height).toBeGreaterThanOrEqual(44);
    expect(Math.abs(statsBox!.y + statsBox!.height / 2 - (dotsBox!.y + dotsBox!.height / 2))).toBeLessThan(1);
    const statsIcon = await stats.locator(".ui-icon").boundingBox();
    expect(statsIcon!.width).toBeGreaterThanOrEqual(26);
    // #980: tab and button text read bold; card names keep their old weight.
    // #1056 moved the rows/copies summary out of the list toolbar, so it no longer
    // carries a text weight to measure.
    const weights = await page.evaluate(() => {
      const weight = (selector: string) => {
        const element = document.querySelector(selector);
        return element ? getComputedStyle(element).fontWeight : null;
      };
      return {
        tab: weight(".topbar nav a"),
        build: weight(".deck-build-toggle"),
        cardName: weight(".deck-entry-name"),
      };
    });
    expect(weights).toEqual({ tab: "600", build: "600", cardName: "400" });
    // #271 removed the header's add-search board selector. #1056 moved the build
    // search (Destination/Quantity/ranking selects) into the bar, so scope
    // the check to the header itself.
    await expect(page.locator(".deck-header-actions select")).toHaveCount(0);

    await choose.click();
    await expect(page.getByRole("searchbox", { name: "Search for a commander" })).toBeFocused();
    await page.keyboard.press("Escape");

    await stats.hover();
    const panel = page.locator(".deck-stats-popover");
    await expect(panel).toBeVisible();
    await expect(panel).toContainText("Average mana cost (nonland cards) 2.00");
    await page.mouse.move(4, 4);
    await page.keyboard.press("Escape");
    await expect(panel).toBeHidden();

    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
    // The bar's deck name fades; a scan in mid-fade reads it as near-invisible text (#2446).
    await page.evaluate(() => Promise.all(document.getAnimations().map((animation) => animation.finished)));
    expect((await scan(page)).violations).toEqual([]);
  }

  // A deck with a Commander has no prompt.
  const commandered = await seedDeck(page, `${title} commandered`, [
    { name: "Fixture Art 01", quantity: 1, board: "commander", oracleId: artOracleId, printingId: artPrintingId },
  ]);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`/#decks/${commandered}`);
  await openEditableList(page);
  await expect(page.locator(".deck-content")).toBeVisible();
  await expect(page.getByRole("button", { name: "Choose commander", exact: true })).toHaveCount(0);
  await page.unroute(factsPattern);
});

test("Adding a card before a commander goes to the mainboard and leaves no floating dismiss banner", async ({
  page,
}, testInfo) => {
  const deckId = await seedDeck(page, `Deck add ${testInfo.project.name} ${Date.now().toString(36)}`, [
    { name: "Fixture Art 01", quantity: 1, board: "mainboard", oracleId: artOracleId, printingId: artPrintingId },
  ]);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`/#decks/${deckId}`);
  await openEditableList(page);
  await expect(page.locator(".deck-content")).toBeVisible();
  const search = page.getByRole("searchbox", { name: "Search cards to add" });
  await search.fill("Fixture Art 02");
  await page
    .getByRole("group", { name: "Card search results" })
    .getByRole("button", { name: "Fixture Art 02", exact: true })
    .click();
  const mainboard = page.locator('section[aria-label="Mainboard"]');
  await expect(mainboard.locator(".deck-entry-row")).toHaveCount(2);
  await expect(page.locator('section[aria-label="Commander"] .deck-entry-row')).toHaveCount(0);
  await expect(page.locator('section[aria-label="Commander"] .deck-commander-slot')).toHaveCount(1);
  await expect(page.getByRole("button", { name: "Choose commander", exact: true })).toBeVisible();
  await expect(page.locator(".deck-message")).toHaveCount(0);
  await expect(page.locator(".deck-validation-saved")).toBeVisible({ timeout: 5000 });
  await expect(page.locator(".deck-validation-saved")).toHaveClass(/deck-save-state--announcer/, { timeout: 6000 });
  expect((await scan(page)).violations).toEqual([]);
});
