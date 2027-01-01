import { randomUUID } from "node:crypto";
import { expect, type Page, test } from "@playwright/test";
import { openDeckRows, openEditableList } from "./deck-actions-helpers.js";

const origin = "http://127.0.0.1:4311";
const CARD_IMAGE_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="420"><rect width="300" height="420" fill="#244236"/></svg>';
const IMAGE_DELAY_MS = 400;

function fixtureCard(number: number) {
  const suffix = String(number).padStart(12, "0");
  return {
    name: `Fixture Art ${String(number).padStart(2, "0")}`,
    oracleId: `40000000-0000-4000-8000-${suffix}`,
    printingId: `30000000-0000-4000-8000-${suffix}`,
  };
}

const cards = [1, 2, 3, 9].map(fixtureCard);
const brokenNormal = `/api/images/${fixtureCard(9).printingId}/-1/normal`;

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
      entries: cards.map((card) => ({
        entryId: randomUUID(),
        name: card.name,
        board: "mainboard",
        quantity: 1,
        identity: { state: "known", oracleId: card.oracleId },
        printing: { state: "printing", printingId: card.printingId, finish: { state: "exact", value: "nonfoil" } },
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

async function mockCardImages(page: Page) {
  await page.route("**/api/images/**", async (route) => {
    if (new URL(route.request().url()).pathname === brokenNormal)
      return route.fulfill({ status: 404, body: "missing" });
    await new Promise((resolve) => setTimeout(resolve, IMAGE_DELAY_MS));
    return route.fulfill({
      status: 200,
      contentType: "image/svg+xml",
      headers: { "cache-control": "private, no-cache" },
      body: CARD_IMAGE_SVG,
    });
  });
}

/** Time from the browser hover event until the requested preview is decoded and visible. */
async function hoverPreview(page: Page, name: string) {
  const card = cards.find((item) => item.name === name);
  expect(card).toBeDefined();
  const imagePath = `/api/images/${card?.printingId}/-1/normal`;
  const requests: string[] = [];
  const recordRequest = (request: { url(): string }) => {
    if (new URL(request.url()).pathname === imagePath) requests.push(request.url());
  };
  page.on("request", recordRequest);
  try {
    const button = page
      .locator(".deck-entry-row")
      .filter({ hasText: name })
      .first()
      .getByRole("button", { name: `View ${name} card details` })
      .first();
    await button.evaluate((element, cardName) => {
      const state = window as unknown as { previewElapsed: number | null };
      state.previewElapsed = null;
      element.addEventListener(
        "mouseenter",
        () => {
          const started = performance.now();
          const check = () => {
            const img = document.querySelector<HTMLImageElement>(".deck-list-preview-card img");
            if (
              img?.alt.startsWith(cardName) &&
              img.complete &&
              img.naturalWidth > 0 &&
              img.getBoundingClientRect().width > 0
            ) {
              state.previewElapsed = performance.now() - started;
            } else if (performance.now() - started < 10_000) {
              requestAnimationFrame(check);
            }
          };
          requestAnimationFrame(check);
        },
        { once: true },
      );
    }, name);
    await button.hover();
    const elapsed = await page.waitForFunction(
      () => (window as unknown as { previewElapsed: number | null }).previewElapsed,
      undefined,
      { timeout: 10_000 },
    );
    expect(requests).toEqual([]);
    return await elapsed.jsonValue();
  } finally {
    page.off("request", recordRequest);
  }
}

test("deck previews paint from preloaded images and a failed image keeps the placeholder", async ({ page }) => {
  test.setTimeout(120_000);
  const requests: string[] = [];
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith("/api/images/")) requests.push(path);
  });
  await mockCardImages(page);
  const deckId = await seedDeck(page, `Image preload ${Date.now().toString(36)}`);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`/#decks/${deckId}`);
  await openDeckRows(page);
  await expect(page.locator(".deck-content")).toBeVisible();
  await expect(page.locator(".deck-entry-row")).toHaveCount(cards.length);

  // The list rows show small scans; only the preload asks for the hover normal
  // scan, so seeing that request proves the idle preload ran.
  const preloadedNormal = `/api/images/${fixtureCard(2).printingId}/-1/normal`;
  await expect.poll(() => requests.includes(preloadedNormal), { timeout: 15_000 }).toBe(true);
  await page.waitForTimeout(IMAGE_DELAY_MS + 300);

  // Allow scheduling under load; the request assertion proves the image was preloaded.
  requests.length = 0;
  expect(await hoverPreview(page, fixtureCard(2).name)).toBeLessThan(300);
  await expect(page.locator(".deck-list-preview-card img")).toBeVisible();
  expect(requests).toEqual([]);

  // A second, not-yet-hovered card is also instant and needs no request.
  expect(await hoverPreview(page, fixtureCard(3).name)).toBeLessThan(300);
  expect(requests).toEqual([]);

  // Build mode reuses the same normal-size row and preview images.
  await openEditableList(page);
  await expect(page.locator(".deck-entry-row")).toHaveCount(cards.length);
  await page.waitForTimeout(IMAGE_DELAY_MS + 500);
  requests.length = 0;
  expect(await hoverPreview(page, fixtureCard(3).name)).toBeLessThan(300);
  expect(requests).toEqual([]);

  // A missing image keeps the existing placeholder instead of breaking the hover.
  await page
    .locator(".deck-entry-row")
    .filter({ hasText: fixtureCard(9).name })
    .first()
    .getByRole("button", { name: `View ${fixtureCard(9).name} card details` })
    .first()
    .hover();
  const unavailable = page.locator(".deck-list-preview-unavailable");
  await expect(unavailable).toBeVisible();
  await expect(unavailable).toContainText(fixtureCard(9).name);
  await expect(page.locator(".deck-list-preview-card img")).toHaveCount(0);

  // Hovering a working card afterwards still paints.
  expect(await hoverPreview(page, fixtureCard(2).name)).toBeLessThan(300);
  await expect(page.locator(".deck-list-preview-card img")).toBeVisible();
});

test("deck preview payload warm-up waits for idle, batches, and keeps the hover fallback", async ({ page }) => {
  test.setTimeout(120_000);
  const printingsRequests: string[] = [];
  const finishedImages = new Set<string>();
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/cards/printings") printingsRequests.push(request.url());
  });
  page.on("requestfinished", (request) => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith("/api/images/")) finishedImages.add(path);
  });
  await page.addInitScript(() => {
    const queue: Array<(deadline: { didTimeout: boolean; timeRemaining: () => number }) => void> = [];
    (window as unknown as { __deckIdleQueue: typeof queue }).__deckIdleQueue = queue;
    window.requestIdleCallback = (
      callback: (deadline: { didTimeout: boolean; timeRemaining: () => number }) => void,
    ) => {
      queue.push(callback);
      return queue.length;
    };
    window.cancelIdleCallback = (handle: number) => {
      queue[handle - 1] = () => undefined;
    };
    (window as unknown as { __flushDeckIdle: () => void }).__flushDeckIdle = () => {
      for (const callback of queue.splice(0)) callback({ didTimeout: false, timeRemaining: () => 50 });
    };
  });
  await mockCardImages(page);
  await page.route(/\/api\/cards\/printings\?printingIds=/, async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as { printings?: Array<{ printingId?: string }> };
    await route.fulfill({
      response,
      json: { printings: (body.printings ?? []).filter((item) => item.printingId !== fixtureCard(2).printingId) },
    });
  });
  await page.route(/\/api\/cards\/printings\?printingId=30000000-0000-4000-8000-000000000002/, (route) =>
    route.fulfill({ status: 500, json: { error: "Fixture preview failure" } }),
  );

  const deckId = await seedDeck(page, `Preview warm-up ${Date.now().toString(36)}`);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`/#decks/${deckId}`);
  await openDeckRows(page);
  await expect(page.locator(".deck-content")).toBeVisible();
  await expect(page.locator(".deck-entry-row")).toHaveCount(cards.length);

  // The first row is interactive before any preview payload request starts.
  const firstRow = page.locator(".deck-entry-row").first();
  await firstRow.dispatchEvent("contextmenu", { clientX: 120, clientY: 120 });
  await expect(page.getByRole("menu")).toBeVisible();
  expect(printingsRequests).toEqual([]);
  await page.keyboard.press("Escape");

  // A hover that arrives before the idle warm-up loads its own payload and paints.
  const warmupPending = page.waitForResponse(/\/api\/cards\/printings\?printingId=/);
  await page
    .locator(".deck-entry-row")
    .filter({ hasText: fixtureCard(3).name })
    .first()
    .getByRole("button", { name: `View ${fixtureCard(3).name} card details` })
    .first()
    .hover();
  await warmupPending;
  await expect(page.locator(".deck-list-preview-card img")).toBeVisible();
  expect(printingsRequests).toHaveLength(1);
  expect(printingsRequests[0]).toContain(`printingId=${fixtureCard(3).printingId}`);

  // Releasing the idle queue starts exactly one batched request for the rest.
  await page.evaluate(
    () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
  );
  const batchPending = page.waitForRequest(
    (request) =>
      new URL(request.url()).pathname === "/api/cards/printings" &&
      new URL(request.url()).searchParams.has("printingIds"),
  );
  const batchSettled = page.waitForResponse((response) => new URL(response.url()).searchParams.has("printingIds"));
  await page.evaluate(() => (window as unknown as { __flushDeckIdle: () => void }).__flushDeckIdle());
  const batch = await batchPending;
  expect(new URL(batch.url()).searchParams.get("printingIds")?.split(",")).toEqual([
    fixtureCard(1).printingId,
    fixtureCard(2).printingId,
    fixtureCard(9).printingId,
  ]);
  await batchSettled;
  expect(printingsRequests.filter((url) => new URL(url).searchParams.has("printingIds"))).toHaveLength(1);
  // Alternate art has its own idle slice after metadata has arrived.
  const warmedNormal = `/api/images/${fixtureCard(1).printingId}/-1/normal`;
  await expect
    .poll(async () => {
      await page.evaluate(() => (window as unknown as { __flushDeckIdle: () => void }).__flushDeckIdle());
      return finishedImages.has(warmedNormal);
    })
    .toBe(true);

  // A warmed card paints with no payload request.
  printingsRequests.length = 0;
  expect(await hoverPreview(page, fixtureCard(1).name)).toBeLessThan(300);
  await expect(page.locator(".deck-list-preview-card img")).toBeVisible();
  expect(printingsRequests).toEqual([]);

  // The omitted card still gets its own request; a failure keeps the placeholder.
  await page
    .locator(".deck-entry-row")
    .filter({ hasText: fixtureCard(2).name })
    .first()
    .getByRole("button", { name: `View ${fixtureCard(2).name} card details` })
    .first()
    .hover();
  const unavailable = page.locator(".deck-list-preview-unavailable");
  await expect(unavailable).toBeVisible();
  await expect(unavailable).toContainText(fixtureCard(2).name);
  await expect(unavailable).toContainText("Fixture preview failure");
  await expect(page.locator(".deck-list-preview-card img")).toHaveCount(0);

  // A working card still paints after the failed one.
  expect(await hoverPreview(page, fixtureCard(3).name)).toBeLessThan(300);
  await expect(page.locator(".deck-list-preview-card img")).toBeVisible();
});
