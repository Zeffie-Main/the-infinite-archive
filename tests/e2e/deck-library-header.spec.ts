import { randomUUID } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { seedDeck } from "./build-seed.js";

const pageOverflow = (page: Page) =>
  page.evaluate(() => {
    const root = document.scrollingElement!;
    return root.scrollHeight - root.clientHeight;
  });

async function expectNoPageScroll(page: Page) {
  await expect.poll(() => pageOverflow(page)).toBeLessThanOrEqual(1);
}

test("Deck library header is one row and the page scrolls only when decks overflow @mobile", async ({
  page,
}, testInfo) => {
  test.setTimeout(120_000);
  const mobile = testInfo.project.name === "chromium-mobile";
  const width = mobile ? 390 : 1280;
  const prefix = `deck-library-header-${testInfo.project.name}-${Date.now().toString(36)}`;
  await page.setViewportSize({ width, height: 800 });
  const health = await (await page.request.get("/api/health")).json();
  const headers = { Origin: "http://127.0.0.1:4311", "x-mtg-tool-write-token": health.writeToken };
  const seeded: string[] = [];
  await page.route("**/api/decks", async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    const response = await route.fetch();
    const body = (await response.json()) as { decks: Array<{ title: string }> };
    await route.fulfill({
      response,
      json: { ...body, decks: body.decks.filter((deck) => deck.title.startsWith(prefix)) },
    });
  });
  try {
    await page.goto("/#decks");
    await expect(page.locator(".deck-library")).toBeVisible();
    await expectNoPageScroll(page);

    const search = page.getByRole("searchbox", { name: "Search", exact: true });
    await expect(search).toBeVisible();
    await expect(search).toHaveAttribute("placeholder", "Search");

    const controls = [
      page.getByRole("tab", { name: "My decks", exact: true }),
      page.getByRole("tab", { name: "Explore", exact: true }),
      page.getByRole("button", { name: "Create new deck", exact: true }),
      page.getByRole("button", { name: "Import", exact: true }),
    ];
    const boxes = [];
    for (const control of controls) {
      await expect(control).toBeVisible();
      const box = await control.boundingBox();
      expect(box).not.toBeNull();
      boxes.push(box!);
    }
    const searchBox = await search.boundingBox();
    expect(searchBox).not.toBeNull();
    if (!mobile) {
      // Fractional boxes between 768 and 1280px: compare the tops with a 2px tolerance.
      const tops = boxes.map((box) => box.y);
      expect(Math.max(...tops) - Math.min(...tops)).toBeLessThanOrEqual(2);
      for (const box of boxes) expect(box.y + box.height).toBeLessThanOrEqual(searchBox!.y);
    } else {
      for (const box of boxes) {
        expect(box.x).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width).toBeLessThanOrEqual(width + 1);
      }
      expect((await page.evaluate(() => document.documentElement.scrollWidth)) <= width + 1).toBe(true);
    }

    seeded.push((await seedDeck(page, `${prefix} one`)).deckId);
    await page.reload();
    await expect(page.locator(".deck-tile")).toHaveCount(1);
    await expectNoPageScroll(page);

    const axe = await new AxeBuilder({ page }).include(".decks-screen").analyze();
    expect(axe.violations).toEqual([]);

    for (let index = 0; index < 7; index += 1) {
      seeded.push((await seedDeck(page, `${prefix} many ${index}`)).deckId);
    }
    await page.reload();
    await expect(page.locator(".deck-tile")).toHaveCount(8);
    // Two rows of decks fit an 800px window since the heading went (#232), so shorten it to overflow.
    await page.setViewportSize({ width, height: 640 });
    await expect.poll(() => pageOverflow(page)).toBeGreaterThan(1);

    // The bar and the search panel keep their exact place while the decks scroll under them (#1829).
    const importButton = page.getByRole("button", { name: "Import", exact: true });
    const atTop = (await importButton.boundingBox())!;
    const searchAtTop = (await search.boundingBox())!;
    await page.setViewportSize({ width, height: 420 });
    await page.mouse.move(width / 2, 300);
    await page.mouse.wheel(0, 400);
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(100);
    expect(Math.abs((await importButton.boundingBox())!.y - atTop.y)).toBeLessThanOrEqual(1);
    expect(Math.abs((await search.boundingBox())!.y - searchAtTop.y)).toBeLessThanOrEqual(1);
    // A tile's own menu button scrolls under the pinned search panel, never over it.
    const menuUnderPanel = await page.evaluate(() => {
      const panel = document.querySelector(".deck-library-controls")!;
      const trigger = document.querySelector(".deck-box-menu__trigger")!;
      const middle = (element: Element) => {
        const box = element.getBoundingClientRect();
        return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
      };
      window.scrollBy({ top: middle(trigger).y - middle(panel).y, behavior: "instant" });
      const { x, y } = middle(trigger);
      return { behind: Math.abs(y - middle(panel).y) <= 1, onTop: panel.contains(document.elementFromPoint(x, y)) };
    });
    expect(menuUnderPanel).toEqual({ behind: true, onTop: true });
    await page.getByRole("tab", { name: "Explore", exact: true }).click();
    await expect(page).toHaveURL(/#decks\/explore$/u);
    await page.getByRole("tab", { name: "My decks", exact: true }).click();
    await expect(page.locator(".deck-tile")).toHaveCount(8);

    // Keyboard focus moving back up never lands behind the bar or the search panel.
    // The window is tall enough for the pinned bars plus one whole tile.
    await page.setViewportSize({ width, height: 640 });
    await page.locator(".deck-tile").last().focus();
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    const firstTile = page.locator(".deck-tile").first();
    const barBottom = async () => {
      const box = (await page.locator(".deck-library-controls").boundingBox())!;
      return box.y + box.height;
    };
    expect((await firstTile.boundingBox())!.y).toBeLessThan((await barBottom()) - 1);
    await firstTile.focus();
    expect((await firstTile.boundingBox())!.y).toBeGreaterThanOrEqual((await barBottom()) - 1);
  } finally {
    const listed = (await (await page.request.get("/api/decks")).json()).decks as Array<{
      deckId: string;
      versionId: string;
    }>;
    for (const deck of listed) {
      if (!seeded.includes(deck.deckId)) continue;
      await page.request.delete(`/api/decks/${deck.deckId}`, {
        headers,
        data: { expectedActiveVersionId: deck.versionId },
      });
    }
  }
});

test("deck tiles show validation after an edit @mobile", async ({ page }, testInfo) => {
  test.setTimeout(120_000);
  const mobile = testInfo.project.name === "chromium-mobile";
  const width = mobile ? 390 : 1280;
  await page.setViewportSize({ width, height: 800 });
  const health = await (await page.request.get("/api/health")).json();
  const headers = { Origin: "http://127.0.0.1:4311", "x-mtg-tool-write-token": health.writeToken };
  const title = `Validation tile ${randomUUID()}`;
  const created = await (await page.request.post("/api/decks", { headers, data: { title } })).json();
  const deckId = created.document.deckId as string;
  const entries = Array.from({ length: 100 }, (_, index) => ({
    entryId: randomUUID(),
    name: `Fixture card ${index}`,
    board: index === 0 ? "commander" : "mainboard",
    quantity: 1,
    identity: { state: "unknown", unresolvedId: randomUUID(), reason: "unresolved" },
    printing: { state: "unlocked" },
  }));
  try {
    const saved = await page.request.post(`/api/decks/${deckId}/versions`, {
      headers,
      data: {
        document: { ...created.document, version: { ...created.document.version, entries } },
        expectedActiveVersionId: created.document.version.versionId,
        expectedCatalogReview: created.catalogReview,
      },
    });
    expect(saved.ok(), await saved.text()).toBe(true);
    const document = (await saved.json()).document;
    const validated = await page.request.post(`/api/decks/${deckId}/validation`, {
      headers,
      data: { versionId: document.version.versionId },
    });
    expect(validated.ok(), await validated.text()).toBe(true);
    const current = await (await page.request.get(`/api/decks/${deckId}`)).json();
    const revised = await page.request.post(`/api/decks/${deckId}/versions`, {
      headers,
      data: {
        document: {
          ...current.document,
          version: {
            ...current.document.version,
            entries: current.document.version.entries.map((entry: { name: string }, index: number) =>
              index === 1 ? { ...entry, name: "Edited fixture card" } : entry,
            ),
          },
        },
        expectedActiveVersionId: current.document.version.versionId,
        expectedCatalogReview: current.catalogReview,
      },
    });
    expect(revised.ok(), await revised.text()).toBe(true);
    const requests: string[] = [];
    page.on("request", (request) => {
      if (/\/api\/decks\/[^/]+\/validation/.test(request.url())) requests.push(request.url());
    });
    await page.goto("/#decks");
    const tile = page.locator(".deck-tile").filter({ hasText: title });
    await expect(tile.getByText("Needs validation")).toBeVisible();
    await expect(tile.locator(".deck-tile-title")).toHaveText(title);
    expect((await page.evaluate(() => document.documentElement.scrollWidth)) <= width + 1).toBe(true);
    expect(requests).toEqual([]);
    expect((await new AxeBuilder({ page }).include(".decks-screen").analyze()).violations).toEqual([]);
    await tile.click();
    const stored = page.waitForResponse(
      (response) => response.request().method() === "POST" && /\/api\/decks\/[^/]+\/validation/.test(response.url()),
    );
    await page.getByRole("button", { name: "Validate", exact: true }).click();
    expect((await stored).ok()).toBe(true);
    await expect(page.getByRole("button", { name: "Validate", exact: true })).toHaveCount(0);
    await page.goto("/#decks");
    const reloaded = page.locator(".deck-tile").filter({ hasText: title });
    await expect(reloaded).toBeVisible();
    await expect(reloaded.getByText("Needs validation")).toHaveCount(0);
  } finally {
    const current = await (await page.request.get(`/api/decks/${deckId}`)).json();
    await page.request.delete(`/api/decks/${deckId}`, {
      headers,
      data: { expectedActiveVersionId: current.document.version.versionId },
    });
  }
});

test("long unbroken deck names wrap so header actions stay in the viewport", async ({ page }, testInfo) => {
  test.setTimeout(120_000);
  const prefix = `deck-title-wrap-${testInfo.project.name}-${Date.now().toString(36)}`;
  const health = await (await page.request.get("/api/health")).json();
  const headers = { Origin: "http://127.0.0.1:4311", "x-mtg-tool-write-token": health.writeToken };
  const { deckId } = await seedDeck(page, `${prefix} deck`);
  const title = "W".repeat(80);

  const renameDeck = async (name: string) => {
    const pencil = page.getByRole("button", { name: "Edit deck name", exact: true });
    await expect(pencil).toBeEnabled();
    await pencil.click();
    await page.getByRole("textbox", { name: "Deck name", exact: true }).fill(name);
    await page.getByRole("button", { name: "Save deck name", exact: true }).click();
    await expect(page.locator("#decks-title")).toHaveText(name);
    await expect(pencil).toBeVisible();
  };

  const expectHeaderActionsInViewport = async (width: number) => {
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    for (const control of [
      page.getByRole("button", { name: "Edit deck name", exact: true }),
      page.getByRole("button", { name: "Build mode", exact: true }),
      page.getByRole("button", { name: "Deck actions", exact: true }),
    ]) {
      await expect(control).toBeVisible();
      const box = await control.boundingBox();
      expect(box).not.toBeNull();
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(width);
    }
  };

  try {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`/#decks/${deckId}`);
    await renameDeck(title);
    for (const viewport of [
      { width: 1280, height: 800 },
      { width: 1024, height: 768 },
    ]) {
      await page.setViewportSize(viewport);
      await expectHeaderActionsInViewport(viewport.width);
      await expect(page.locator("#decks-title")).toHaveText(title);
    }

    await page.setViewportSize({ width: 1280, height: 800 });
    const spacedTitle = `Long spaced deck name ${"with ordinary words ".repeat(4)}`.trim();
    await renameDeck(spacedTitle);
    await expectHeaderActionsInViewport(1280);
    await expect(page.locator("#decks-title")).toHaveText(spacedTitle);
  } finally {
    const listed = (await (await page.request.get("/api/decks")).json()).decks as Array<{
      deckId: string;
      versionId: string;
    }>;
    const deck = listed.find((candidate) => candidate.deckId === deckId);
    if (deck) {
      await page.request.delete(`/api/decks/${deck.deckId}`, {
        headers,
        data: { expectedActiveVersionId: deck.versionId },
      });
    }
  }
});
