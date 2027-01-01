import { randomUUID } from "node:crypto";
import { expect, type Page, test } from "@playwright/test";

async function seedDeck(page: Page, title: string) {
  const health = await (await page.request.get("/api/health")).json();
  const headers = { Origin: "http://127.0.0.1:4311", "x-mtg-tool-write-token": health.writeToken };
  const created = await page.request.post("/api/decks", { headers, data: { title } });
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
          entries: [
            {
              entryId: randomUUID(),
              board: "mainboard",
              name: "Fixture Art 01",
              quantity: 1,
              identity: { state: "known", oracleId: "40000000-0000-4000-8000-000000000001" },
              printing: {
                state: "printing",
                printingId: "30000000-0000-4000-8000-000000000001",
                finish: { state: "exact", value: "nonfoil" },
              },
            },
          ],
        },
      },
    },
  });
  expect(saved.ok(), await saved.text()).toBe(true);
  return document.deckId as string;
}

const groupBy = (page: Page) => page.locator("#deck-factual-controls label", { hasText: "Group by" }).locator("select");
const organize = (page: Page) => page.getByRole("button", { name: "Sort, filter, and group cards" });

test("default deck view: the four view controls sit at the right under Collection @mobile", async ({
  page,
}, testInfo) => {
  const deckId = await seedDeck(page, `View Controls ${testInfo.project.name}`);
  await page.goto(`/#decks/${deckId}`);
  const collection = page.locator(".deck-construction-controls .deck-collection-toggle");
  await expect(collection).toBeVisible();
  const anchor = (await collection.boundingBox())!;
  const viewport = page.viewportSize()!;
  const controls = [
    ...(await Promise.all(
      ["List", "Columns", "Stacks"].map((name) => page.getByRole("button", { name, exact: true })),
    )),
    organize(page),
  ];
  for (const control of controls) {
    await expect(control).toBeVisible();
    const box = (await control.boundingBox())!;
    expect(box.y).toBeGreaterThanOrEqual(anchor.y + anchor.height - 1);
    expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
  }
  const last = (await organize(page).boundingBox())!;
  expect(last.x + last.width).toBeGreaterThan(anchor.x); // right-aligned, ends under or past Collection
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test("default deck view: Stacks group by type unless Organize says otherwise", async ({ page }, testInfo) => {
  const deckId = await seedDeck(page, `Stacks Type ${testInfo.project.name}`);
  await page.goto(`/#decks/${deckId}`);
  await organize(page).click();
  await expect(groupBy(page)).toHaveValue("none"); // List stays ungrouped
  await page.getByRole("button", { name: "Stacks", exact: true }).click();
  await expect(groupBy(page)).toHaveCount(0);
  await organize(page).click();
  await expect(groupBy(page)).toHaveValue("type");
  await groupBy(page).selectOption("none");
  await expect(groupBy(page)).toHaveValue("none");
  await groupBy(page).selectOption("type");
  await expect(groupBy(page)).toHaveValue("type");
});

test("default deck view: a stored Stacks view from an earlier session opens and Organize reaches none", async ({
  page,
}, testInfo) => {
  const deckId = await seedDeck(page, `Stored Stacks ${testInfo.project.name}`);
  await page.goto(`/#decks/${deckId}`);
  await page.getByRole("button", { name: "Stacks", exact: true }).click();
  await page.reload();
  await expect(page.getByRole("button", { name: "Stacks", exact: true })).toHaveAttribute("aria-pressed", "true");
  await organize(page).click();
  await expect(groupBy(page)).toHaveValue("type");
  await groupBy(page).selectOption("none");
  await expect(groupBy(page)).toHaveValue("none");
});
