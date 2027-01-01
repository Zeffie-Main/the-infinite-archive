import { randomUUID } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import { openDeckRows } from "./deck-actions-helpers.js";

test("saved legality appears immediately and an edited version needs validation", async ({ page }) => {
  const health = await (await page.request.get("/api/health")).json();
  const headers = { Origin: "http://127.0.0.1:4311", "x-mtg-tool-write-token": health.writeToken };
  const title = `Stored legality ${Date.now()}`;
  const created = await (await page.request.post("/api/decks", { headers, data: { title } })).json();
  const entries = [
    {
      entryId: randomUUID(),
      name: "Partner Test",
      board: "commander",
      quantity: 1,
      identity: { state: "known", oracleId: "40000000-0000-4000-8000-000000000022" },
      printing: { state: "unlocked" },
    },
    {
      entryId: randomUUID(),
      name: "Island",
      board: "mainboard",
      quantity: 99,
      identity: { state: "known", oracleId: "50000000-0000-4000-8000-000000000001" },
      printing: { state: "unlocked" },
    },
  ];
  const saved = await page.request.post(`/api/decks/${created.document.deckId}/versions`, {
    headers,
    data: {
      expectedActiveVersionId: created.document.version.versionId,
      expectedCatalogReview: created.catalogReview,
      document: { ...created.document, version: { ...created.document.version, entries } },
    },
  });
  expect(saved.ok(), await saved.text()).toBe(true);
  const deckId = created.document.deckId;
  await page.goto(`/#decks/${deckId}`);
  await page.getByRole("button", { name: "Validate", exact: true }).click();
  await expect(page.locator(".deck-validation-state--valid")).toHaveText("Legal");
  await page.getByRole("button", { name: "Back to decks", exact: true }).click();
  await expect(page.locator(".deck-library")).toBeVisible();
  await page.evaluate(() => {
    (window as unknown as { sawValidate: boolean }).sawValidate = false;
    new MutationObserver(() => {
      if (document.querySelector(".deck-validation-validate"))
        (window as unknown as { sawValidate: boolean }).sawValidate = true;
    }).observe(document.body, { childList: true, subtree: true });
  });
  await page.goBack();
  await expect(page.locator(".deck-validation-state--valid")).toHaveText("Legal");
  expect(await page.evaluate(() => (window as unknown as { sawValidate: boolean }).sawValidate)).toBe(false);
  expect((await new AxeBuilder({ page }).include(".deck-validation-summary").analyze()).violations).toEqual([]);
  await openDeckRows(page);
  await page.getByRole("button", { name: "Increase Island quantity" }).click();
  await expect(page.locator("[data-save-state]")).toHaveAttribute("data-save-state", "idle");
  await page.getByRole("button", { name: "Back to decks", exact: true }).click();
  await expect(page.locator(".deck-library")).toBeVisible();
  await page.goBack();
  await expect(page.getByRole("button", { name: "Validate", exact: true })).toBeVisible();
  await expect(page.locator(".deck-validation-state--valid")).toHaveCount(0);
});
