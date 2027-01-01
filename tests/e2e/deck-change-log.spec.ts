import { randomUUID } from "node:crypto";
import { expect, type Page, test } from "@playwright/test";
import type { DeckDocument } from "../../packages/shared/src/index.js";

// Revision 1 is empty; 2 adds two copies; 3 adds one more; 4 only renames the deck.
async function seed(page: Page, revisions = 4, open = true) {
  const health = await (await page.request.get("/api/health")).json();
  const headers = {
    Origin: new URL(test.info().project.use.baseURL ?? "").origin,
    "x-mtg-tool-write-token": health.writeToken as string,
  };
  const directory = await (await page.request.get("/api/decks")).json();
  const created = await page.request.post("/api/decks", {
    headers,
    data: { title: `Authored change log ${randomUUID()}`, expectedCatalogReview: directory.catalogReview },
  });
  expect(created.ok(), await created.text()).toBe(true);
  let current = (await created.json()).document as DeckDocument;
  const entry = {
    entryId: randomUUID(),
    board: "mainboard" as const,
    name: "Authored Change Card",
    identity: { state: "unknown" as const, unresolvedId: randomUUID(), reason: "unresolved" },
    printing: { state: "unlocked" as const },
  };
  for (let revision = 2; revision <= revisions; revision++) {
    const saved = await (await page.request.get(`/api/decks/${current.deckId}`)).json();
    const quantity = revision === 2 ? 2 : 3;
    const response = await page.request.post(`/api/decks/${current.deckId}/versions`, {
      headers,
      data: {
        expectedActiveVersionId: current.version.versionId,
        expectedCatalogReview: saved.catalogReview,
        document: {
          ...current,
          version: {
            ...current.version,
            title: revision === 4 ? `${current.version.title} renamed` : current.version.title,
            entries: [{ ...entry, quantity }],
          },
        },
      },
    });
    expect(response.ok(), await response.text()).toBe(true);
    current = (await response.json()).document as DeckDocument;
  }
  await page.goto(`/#decks/${current.deckId}`);
  await page.reload();
  if (open) await page.getByText("Version history", { exact: true }).click();
  return { current, cardName: entry.name };
}

const log = (page: Page) => page.getByRole("region", { name: "Recent changes", exact: true });

test("deck change log lists adjacent revisions newest first and compares the exact pair @mobile", async ({
  page,
}, info) => {
  const { cardName } = await seed(page);
  let writes = 0;
  page.on("request", (request) => {
    if (!["GET", "HEAD", "OPTIONS"].includes(request.method()) && new URL(request.url()).pathname.startsWith("/api/"))
      writes++;
  });
  const rows = log(page).locator("li");
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(0)).toContainText("Change 4");
  await expect(rows.nth(0)).toContainText("No card changes");
  await expect(rows.nth(1)).toContainText("Change 3");
  await expect(rows.nth(1)).toContainText(`${cardName} +1`);
  await expect(rows.nth(2)).toContainText("Change 2");
  await expect(rows.nth(2)).toContainText(`${cardName} +2`);
  await expect(log(page).getByRole("button", { name: "Show older" })).toHaveCount(0);
  if (info.project.name.includes("mobile")) {
    await page.setViewportSize({ width: 390, height: 700 });
    const bounds = await page.evaluate(() => ({
      width: document.documentElement.clientWidth,
      scroll: document.documentElement.scrollWidth,
    }));
    expect(bounds.scroll).toBeLessThanOrEqual(bounds.width);
  }
  await rows.nth(1).getByRole("button", { name: "Compare" }).click();
  const dialog = page.getByRole("dialog", { name: "Compare saved versions", exact: true });
  await expect(dialog.getByLabel("From change", { exact: true })).toHaveValue(/.+/);
  await expect(dialog.getByText("Change 2 → 3", { exact: false })).toBeVisible();
  await expect(dialog.locator(".deck-version-comparison-rows > li")).toHaveCount(1);
  expect((await dialog.boundingBox())!.width).toBeLessThanOrEqual(page.viewportSize()!.width);
  await dialog.getByRole("button", { name: "Close comparison", exact: true }).click();
  expect(writes).toBe(0);
});

test("deck change log says when there is no earlier revision", async ({ page }) => {
  await seed(page, 1);
  await expect(log(page).getByText("No earlier saved revision to compare.", { exact: true })).toBeVisible();
});

test("deck change log shows one failed pair as unavailable and retries it", async ({ page }) => {
  const { current } = await seed(page, 3, false);
  const versions = await (await page.request.get(`/api/decks/${current.deckId}/versions`)).json();
  const second = versions.versions.find((version: { revision: number }) => version.revision === 2);
  await page.route(`**/api/decks/${current.deckId}/versions/${second.versionId}`, (route) =>
    route.fulfill({
      status: 503,
      contentType: "application/json",
      body: JSON.stringify({ error: "Authored failure" }),
    }),
  );
  await page.getByText("Version history", { exact: true }).click();
  const rows = log(page).locator("li");
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0).getByText("Unavailable")).toBeVisible();
  await expect(rows.nth(1).getByText("Unavailable")).toBeVisible();
  await page.unroute(`**/api/decks/${current.deckId}/versions/${second.versionId}`);
  await rows.nth(0).getByRole("button", { name: "Retry" }).click();
  await expect(rows.nth(0)).toContainText("+1");
  await expect(rows.nth(1).getByText("Unavailable")).toBeVisible();
});
