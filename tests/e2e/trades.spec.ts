import { expect, type Page, test } from "@playwright/test";

const PIXEL =
  '<svg xmlns="http://www.w3.org/2000/svg" width="488" height="680"><rect width="488" height="680" fill="#3a3a3a"/></svg>';

/** Trades other tests left in the shared store are removed, so each test starts from the empty list. */
async function clearTrades(page: Page) {
  const { writeToken } = await (await page.request.get("/api/health")).json();
  const headers = { Origin: "http://127.0.0.1:4311", "x-mtg-tool-write-token": writeToken };
  const { trades } = await (await page.request.get("/api/trades")).json();
  for (const { id } of trades) await page.request.delete(`/api/trades/${id}`, { headers, data: {} });
}

const side = (page: Page, sideKey: "give" | "get") => page.locator(`[data-trade-side="${sideKey}"]`);
const row = (page: Page, sideKey: "give" | "get", name: string) =>
  side(page, sideKey).locator(".trade-row").filter({ hasText: name });

async function add(page: Page, sideKey: "give" | "get", name: string) {
  await side(page, sideKey).getByRole("button", { name: "Add card" }).click();
  const dialog = page.getByRole("dialog", { name: "Add a card" });
  const search = dialog.getByRole("searchbox", { name: "Search cards to add" });
  await search.fill(name);
  await dialog
    .getByRole("button", { name: new RegExp(`^${name}$`) })
    .first()
    .click();
  const picker = page.getByRole("dialog", { name: "Change printing" });
  await picker
    .getByRole("button", { name: /^Choose / })
    .first()
    .click();
  await expect(picker).toBeHidden();
  await expect(row(page, sideKey, name)).toBeVisible();
  await expect(side(page, sideKey).getByRole("button", { name: "Add card" })).toBeFocused();
}

async function setOwnPrice(page: Page, sideKey: "give" | "get", name: string, price: string) {
  await side(page, sideKey)
    .getByRole("button", { name: `${name} options` })
    .click();
  await page
    .getByRole("menu", { name: `${name} actions` })
    .getByRole("menuitem", { name: "Set your own price" })
    .click();
  const field = page.getByRole("textbox", { name: `Price per copy for ${name}` });
  await field.fill(price);
  await field.press("Enter");
  await expect(row(page, sideKey, name)).toContainText("Your price");
}

test.beforeEach(async ({ page }) => {
  await page.route("**/api/images/**", (route) => route.fulfill({ contentType: "image/svg+xml", body: PIXEL }));
  await clearTrades(page);
  await page.goto("/#trades");
});

test("a trade is created, filled, totals its sides, survives reload and is deleted", async ({ page }) => {
  await expect(page.getByRole("heading", { name: "No trades yet" })).toBeVisible();
  await page.getByRole("button", { name: "New trade" }).click();
  await expect(page).toHaveURL(/#trades\/[0-9a-f-]{36}$/u);
  await expect(page.getByRole("heading", { level: 1, name: "Trade 1" })).toBeVisible();

  await add(page, "give", "Island");
  await add(page, "get", "Fixture Art 01");
  await setOwnPrice(page, "give", "Island", "5.00");
  await setOwnPrice(page, "get", "Fixture Art 01", "6.50");

  await expect(page.getByLabel("You give total")).toHaveText("$5.00");
  await expect(page.getByLabel("You get total")).toHaveText("$6.50");
  await expect(page.getByLabel("Trade summary")).toContainText("You get $1.50 more");

  await expect
    .poll(async () => {
      const id = page.url().split("/").at(-1);
      const saved = await (await page.request.get(`/api/trades/${id}`)).json();
      return [
        saved.give.rows[0]?.customPriceCents,
        saved.get.rows[0]?.customPriceCents,
        saved.give.rows.length,
        saved.get.rows.length,
      ];
    })
    .toEqual([500, 650, 1, 1]);

  await page.reload();
  await expect(page.getByRole("heading", { level: 1, name: "Trade 1" })).toBeVisible();
  await expect(row(page, "give", "Island")).toBeVisible();
  await expect(row(page, "get", "Fixture Art 01")).toBeVisible();
  await expect(row(page, "give", "Island")).toContainText("Your price");
  await expect(page.getByLabel("You give total")).toHaveText("$5.00");
  await expect(page.getByLabel("You get total")).toHaveText("$6.50");
  await expect(page.getByLabel("Trade summary")).toContainText("You get $1.50 more");

  await page.getByRole("button", { name: "Trade actions" }).click();
  await page.getByRole("menu", { name: "Trade actions" }).getByRole("menuitem", { name: "Delete" }).click();
  const question = page.getByRole("dialog", { name: "Delete trade?" });
  await expect(question).toContainText("Trade 1");
  await question.getByRole("button", { name: "Delete", exact: true }).click();
  await expect(page).toHaveURL(/#trades$/u);
  await expect(page.getByRole("heading", { name: "No trades yet" })).toBeVisible();
});
