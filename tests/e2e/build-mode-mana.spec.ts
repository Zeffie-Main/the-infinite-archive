import { randomUUID } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import { seedDeck } from "./build-seed.js";

test("build-mode-mana omits the Stats panel when the card cache is missing @mobile", async ({ page }, testInfo) => {
  // The deck name fades into the tab bar; a contrast check during the fade reads half-mixed colors.
  await page.emulateMedia({ reducedMotion: "reduce" });
  if (testInfo.project.name !== "chromium-mobile") await page.setViewportSize({ width: 1280, height: 800 });
  const { deckId } = await seedDeck(page, `Builder mana ${randomUUID()}`);
  const { document } = await (await page.request.get(`/api/decks/${deckId}`)).json();
  const manaPath = `/api/decks/${deckId}/mana`;
  await page.route(`**${manaPath}?*`, (route) => route.fulfill({ json: { status: "missing-card-cache" } }));
  const manaRequests: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname === manaPath) manaRequests.push(url.searchParams.get("versionId") ?? "");
  });

  await page.goto(`/#decks/${deckId}`);
  const manaResponse = page.waitForResponse((response) => new URL(response.url()).pathname === manaPath);
  await page.getByRole("button", { name: "Build mode", exact: true }).click();
  expect(await (await manaResponse).json()).toEqual({ status: "missing-card-cache" });
  await page.getByRole("tab", { name: "Stats", exact: true }).press("Enter");
  const stats = page.getByRole("region", { name: "Stats", exact: true });
  await expect(stats).toBeFocused();
  await expect(stats.getByRole("heading", { name: "Mana", exact: true })).toHaveCount(0);
  await expect(stats.getByText("Mana could not be loaded.", { exact: true })).toHaveCount(0);
  expect(manaRequests).toEqual([document.version.versionId]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
});
