import { randomUUID } from "node:crypto";
import { expect, type Page, test } from "@playwright/test";
import { openDeckRows } from "./deck-actions-helpers.js";

const origin = "http://127.0.0.1:4311";
const CARD_IMAGE_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="420"><rect width="300" height="420" fill="#244236"/></svg>';
const TWO_FACED = {
  name: "Fixture Dawn // Fixture Dusk",
  oracleId: "10000000-0000-4000-8000-000000000001",
  printingId: "20000000-0000-4000-8000-000000000001",
};
const SINGLE_FACED = {
  name: "Fixture Art 01",
  oracleId: "40000000-0000-4000-8000-000000000001",
  printingId: "30000000-0000-4000-8000-000000000001",
};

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
      entries: [TWO_FACED, SINGLE_FACED].map((card) => ({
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
  await page.route("**/api/images/**", (route) =>
    route.fulfill({
      status: 200,
      contentType: "image/svg+xml",
      headers: { "cache-control": "private, no-cache" },
      body: CARD_IMAGE_SVG,
    }),
  );
}

function recordImageRequests(page: Page) {
  const requests: string[] = [];
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith("/api/images/")) requests.push(path);
  });
  return requests;
}

const rowFor = (page: Page, name: string) => page.locator(".deck-entry-row").filter({ hasText: name }).first();
const stackItemFor = (page: Page, name: string) =>
  page.locator(".card-stack-item").filter({ has: page.getByRole("button", { name: new RegExp(`View ${name}`) }) });

test("a double-faced card preview flips to its back face and a single-faced card has no arrow", async ({ page }) => {
  test.setTimeout(120_000);
  const imageRequests = recordImageRequests(page);
  await mockCardImages(page);
  const deckId = await seedDeck(page, `Flip preview ${Date.now().toString(36)}`);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`/#decks/${deckId}`);
  await openDeckRows(page);
  const preview = page.locator(".deck-list-preview");
  const backImage = `/api/images/${TWO_FACED.printingId}/1/normal`;

  // The idle warm-up loads every loaded face, including the back.
  await expect.poll(() => imageRequests.includes(backImage), { timeout: 15_000 }).toBe(true);
  await page.waitForTimeout(600);

  await rowFor(page, "Fixture Dawn").getByRole("button").first().hover();
  await expect(preview.locator(".deck-list-preview-card img")).toHaveAttribute(
    "src",
    `/api/images/${TWO_FACED.printingId}/0/normal`,
  );
  const arrow = preview.getByRole("button", { name: "Flip card" });
  await expect(arrow).toBeVisible();
  await expect(arrow).toHaveCSS("opacity", "0.85");
  await expect(arrow).toHaveAttribute("aria-pressed", "false");

  await arrow.hover();
  await expect(arrow).toHaveCSS("opacity", "1");
  imageRequests.length = 0;
  await arrow.click();
  await expect(preview.locator(".deck-list-preview-card img")).toHaveAttribute("src", backImage);
  await expect(arrow).toHaveAttribute("aria-pressed", "true");
  await expect(preview.locator(".deck-list-preview-card img")).toHaveCSS("animation-name", "card-face-reveal-back");
  await page.waitForTimeout(250);
  expect(imageRequests).toEqual([]);

  // A single-faced card has no arrow, and going back to the DFC starts on its front.
  await rowFor(page, "Fixture Art 01").getByRole("button").first().hover();
  await expect(preview.locator(".deck-list-preview-title")).toContainText("Fixture Art 01");
  await expect(preview.getByRole("button", { name: "Flip card" })).toHaveCount(0);
  await rowFor(page, "Fixture Dawn").getByRole("button").first().hover();
  await expect(arrow).toHaveAttribute("aria-pressed", "false");
  await expect(preview.locator(".deck-list-preview-card img")).toHaveAttribute(
    "src",
    `/api/images/${TWO_FACED.printingId}/0/normal`,
  );

  // The arrow is a real button: Enter and Space flip it without the mouse.
  await arrow.focus();
  await page.keyboard.press("Enter");
  await expect(preview.locator(".deck-list-preview-card img")).toHaveAttribute("src", backImage);
  await page.keyboard.press("Space");
  await expect(preview.locator(".deck-list-preview-card img")).toHaveAttribute(
    "src",
    `/api/images/${TWO_FACED.printingId}/0/normal`,
  );
  await expect(preview.locator(".deck-list-preview-card img")).toHaveCSS("animation-name", "card-face-reveal-front");

  // Reduced motion still flips, but never starts the turn.
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.keyboard.press("Enter");
  await expect(preview.locator(".deck-list-preview-card img")).toHaveAttribute("src", backImage);
  await expect(preview.locator(".deck-list-preview-card img")).toHaveCSS("animation-name", "none");
});

test("a low-resolution picture has a mark at the bottom right of the large preview (#2007)", async ({ page }) => {
  await mockCardImages(page);
  // Only the double-faced card's front has a low-resolution scan.
  await page.route("**/api/cards/printings?**", async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    // The deck preloads its rows in one batch; a single printing answers on its own.
    const results = body.printings?.map((item: { result: unknown }) => item.result) ?? [body];
    for (const variant of results.flatMap((result: { variants?: unknown[] }) => result.variants ?? []))
      if (variant.printingId === TWO_FACED.printingId)
        for (const image of variant.images) image.status = image.faceIndex === 0 ? "lowres" : "highres_scan";
    await route.fulfill({ response, json: body });
  });
  const deckId = await seedDeck(page, `Low resolution ${Date.now().toString(36)}`);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`/#decks/${deckId}`);
  await openDeckRows(page);
  const preview = page.locator(".deck-list-preview");
  const mark = preview.getByRole("button", { name: "Low-resolution picture" });

  await rowFor(page, "Fixture Dawn").getByRole("button").first().hover();
  await expect(mark).toBeVisible({ timeout: 15_000 });
  const card = (await preview.locator(".deck-list-preview-card img").boundingBox())!;
  const box = (await mark.boundingBox())!;
  expect(box.x).toBeGreaterThan(card.x + card.width / 2);
  expect(box.y).toBeGreaterThan(card.y + card.height / 2);
  expect(box.x + box.width).toBeLessThanOrEqual(card.x + card.width);
  expect(box.y + box.height).toBeLessThanOrEqual(card.y + card.height);

  await mark.hover();
  await expect(page.getByRole("tooltip")).toHaveText(
    "Low-resolution picture. Scryfall has no sharper scan of this printing yet.",
  );
  await mark.click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await preview.getByRole("button", { name: "Flip card" }).click();
  await expect(mark).toHaveCount(0);
});

test("a stack card flips only itself without opening details, in default and build stacks", async ({ page }) => {
  test.setTimeout(120_000);
  await mockCardImages(page);
  const deckId = await seedDeck(page, `Flip stacks ${Date.now().toString(36)}`);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`/#decks/${deckId}`);
  await openDeckRows(page);
  await page.getByRole("button", { name: "Stacks", exact: true }).click();
  const item = stackItemFor(page, "Fixture Dawn").first();
  const arrow = item.getByRole("button", { name: "Flip card" });
  await expect(arrow).toBeVisible({ timeout: 15_000 });
  await expect(item.getByRole("button", { name: /View Fixture Dawn/ })).toBeVisible();
  await expect(stackItemFor(page, "Fixture Art 01").getByRole("button", { name: "Flip card" })).toHaveCount(0);

  await arrow.click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(item.locator("img")).toHaveAttribute("src", `/api/images/${TWO_FACED.printingId}/1/normal`);

  await page.getByRole("button", { name: "Build mode", exact: true }).click();
  const buildItem = stackItemFor(page, "Fixture Dawn").first();
  const buildArrow = buildItem.getByRole("button", { name: "Flip card" });
  await expect(buildArrow).toBeVisible({ timeout: 15_000 });
  await buildArrow.click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(buildItem.locator("img")).toHaveAttribute("src", `/api/images/${TWO_FACED.printingId}/1/normal`);
});

test("a stack card's flip arrow stays on its card at phone width @mobile", async ({ page }) => {
  await mockCardImages(page);
  const deckId = await seedDeck(page, `Flip stacks mobile ${Date.now().toString(36)}`);
  await page.goto(`/#decks/${deckId}`);
  await openDeckRows(page);
  await page.getByRole("button", { name: "Stacks", exact: true }).click();
  const item = stackItemFor(page, "Fixture Dawn").first();
  const arrow = item.getByRole("button", { name: "Flip card" });
  await expect(arrow).toBeVisible({ timeout: 15_000 });

  const cardBox = (await item.boundingBox())!;
  const arrowBox = (await arrow.boundingBox())!;
  expect(arrowBox.x).toBeGreaterThanOrEqual(cardBox.x);
  expect(arrowBox.x + arrowBox.width).toBeLessThanOrEqual(cardBox.x + cardBox.width + 1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);

  await arrow.click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(item.locator("img")).toHaveAttribute("src", `/api/images/${TWO_FACED.printingId}/1/normal`);
});
