import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

// Three copies of one fixture card: the first is nonfoil; the middle (covered) and last (fully visible) are foil.

test("a foil card's sheen stays on its own visible area in Stacks view @mobile", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const health = await (await page.request.get("/api/health")).json();
  const headers = { Origin: "http://127.0.0.1:4311", "x-mtg-tool-write-token": health.writeToken };
  const created = await page.request.post("/api/decks", { headers, data: { title: "Foil stacks" } });
  expect(created.ok(), await created.text()).toBe(true);
  const { document, catalogReview } = await created.json();
  const saved = await page.request.post(`/api/decks/${document.deckId}/versions`, {
    headers,
    data: {
      expectedActiveVersionId: document.version.versionId,
      expectedCatalogReview: catalogReview,
      document: {
        ...document,
        version: {
          ...document.version,
          entries: ["nonfoil", "foil", "foil"].map((finish, index) => ({
            // Equal names sort by entry id, so fixed ascending ids pin the stack order.
            entryId: `00000000-0000-4000-8000-00000000000${index + 1}`,
            board: "mainboard",
            name: "Fixture Dawn // Fixture Dusk",
            quantity: 1,
            identity: { state: "known", oracleId: "10000000-0000-4000-8000-000000000001" },
            printing: {
              state: "printing",
              printingId: "20000000-0000-4000-8000-000000000001",
              finish: { state: "exact", value: finish },
            },
          })),
        },
      },
    },
  });
  expect(saved.ok(), await saved.text()).toBe(true);
  const image = await page.request.get("/test-assets/card.svg");
  await page.route("**/api/images/**", (route) => route.fulfill({ response: image }));
  await page.goto(`/#decks/${document.deckId}`);
  await page.getByRole("button", { name: "Stacks", exact: true }).click();

  const card = (n: number) => page.locator(".card-stack-card").nth(n - 1);
  for (const n of [1, 2, 3]) {
    await expect
      .poll(() =>
        card(n)
          .locator("img")
          .evaluate((img: HTMLImageElement) => img.naturalWidth),
      )
      .toBeGreaterThan(0);
  }
  const overlay = (n: number) => card(n).locator(".foil-sheen-overlay");
  await page.mouse.move(0, 0);

  await expect(overlay(1)).toHaveCount(0);
  const face = (await card(2).locator("img").boundingBox())!;
  const checkFullFace = async () => {
    const box = (await overlay(2).boundingBox())!;
    expect(box.x).toBeCloseTo(face.x, 0);
    expect(box.y).toBeCloseTo(face.y, 0);
    expect(box.width).toBeCloseTo(face.width, 0);
    expect(box.height).toBeCloseTo(face.width * 1.4, 0);
  };
  await checkFullFace();
  const lastOverlay = (await overlay(3).boundingBox())!;
  const lastFace = (await card(3).locator("img").boundingBox())!;
  expect(lastOverlay.height).toBeCloseTo(lastFace.height, 0);

  await card(2).hover();
  await expect(card(2).locator("..")).toHaveAttribute("data-open", "true");
  await checkFullFace();
});

// List and Build's List share DeckCardList; the thumbnail sheen is the same overlay Stacks uses.
test("a foil entry sheens its whole List thumbnail; nonfoil and unknown finish do not @mobile", async ({ page }) => {
  const health = await (await page.request.get("/api/health")).json();
  const headers = { Origin: "http://127.0.0.1:4311", "x-mtg-tool-write-token": health.writeToken };
  const created = await page.request.post("/api/decks", { headers, data: { title: "Foil list" } });
  expect(created.ok(), await created.text()).toBe(true);
  const { document, catalogReview } = await created.json();
  const saved = await page.request.post(`/api/decks/${document.deckId}/versions`, {
    headers,
    data: {
      expectedActiveVersionId: document.version.versionId,
      expectedCatalogReview: catalogReview,
      document: {
        ...document,
        version: {
          ...document.version,
          entries: (["nonfoil", "foil", "any"] as const).map((finish, index) => ({
            entryId: `40000000-0000-4000-8000-00000000000${index + 1}`,
            board: "mainboard",
            name: "Fixture Dawn // Fixture Dusk",
            quantity: 1,
            identity: { state: "known", oracleId: "10000000-0000-4000-8000-000000000001" },
            printing: {
              state: "printing",
              printingId: "20000000-0000-4000-8000-000000000001",
              finish: finish === "any" ? { state: "any" } : { state: "exact", value: finish },
            },
          })),
        },
      },
    },
  });
  expect(saved.ok(), await saved.text()).toBe(true);
  const image = await page.request.get("/test-assets/card.svg");
  await page.route("**/api/images/**", (route) => route.fulfill({ response: image }));
  await page.goto(`/#decks/${document.deckId}`);
  await page.getByRole("button", { name: "List", exact: true }).click();

  const row = (n: number) => page.locator(`[data-entry-id="40000000-0000-4000-8000-00000000000${n}"]`);
  await expect
    .poll(() =>
      row(2)
        .locator(".deck-entry-thumbnail img")
        .evaluate((img: HTMLImageElement) => img.naturalWidth),
    )
    .toBeGreaterThan(0);
  const thumbnail = row(2).locator(".deck-entry-thumbnail");
  const overlay = thumbnail.locator(".foil-sheen-overlay");
  await expect(overlay).toHaveCount(1);
  await expect(row(1).locator(".foil-sheen-overlay")).toHaveCount(0);
  await expect(row(3).locator(".foil-sheen-overlay")).toHaveCount(0);

  // The sheen uses the shared rainbow band and covers the whole thumbnail inside its rounded frame.
  const style = await overlay.evaluate((element) => {
    const computed = getComputedStyle(element);
    return {
      background: computed.backgroundImage,
      animation: computed.animationName,
      radius: computed.borderRadius,
    };
  });
  expect(style.background).toContain("linear-gradient");
  expect(style.animation).toBe("foil-sheen");
  const frame = (await thumbnail.boundingBox())!;
  const sheen = (await overlay.boundingBox())!;
  expect(sheen.x).toBeGreaterThanOrEqual(frame.x);
  expect(sheen.y).toBeGreaterThanOrEqual(frame.y);
  expect(sheen.x + sheen.width).toBeLessThanOrEqual(frame.x + frame.width);
  expect(sheen.y + sheen.height).toBeLessThanOrEqual(frame.y + frame.height);
  expect(sheen.width).toBeGreaterThanOrEqual(frame.width - 2);
  expect(sheen.height).toBeGreaterThanOrEqual(frame.height - 2);
  expect(style.radius).toBe(await thumbnail.evaluate((element) => getComputedStyle(element).borderRadius));

  // Reduced motion parks the same band on the card, exactly as Stacks does.
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(overlay).toHaveCSS("animation-name", "none");
  await expect(overlay).toHaveCSS("background-position", "50% 0px");
  await page.emulateMedia({ reducedMotion: "no-preference" });

  expect((await new AxeBuilder({ page }).include(".deck-card-list").analyze()).violations).toEqual([]);
});
