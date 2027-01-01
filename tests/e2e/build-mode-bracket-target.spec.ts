import { randomUUID } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

test("build-mode-bracket-target offers no target for an empty deck and rejects saving one @mobile", async ({
  page,
}, testInfo) => {
  // The deck name fades into the tab bar; a contrast check during the fade reads half-mixed colors.
  await page.emulateMedia({ reducedMotion: "reduce" });
  if (testInfo.project.name !== "chromium-mobile") await page.setViewportSize({ width: 1280, height: 800 });
  const health = await (await page.request.get("/api/health")).json();
  const headers = { Origin: "http://127.0.0.1:4311", "x-mtg-tool-write-token": health.writeToken };
  const response = await page.request.post("/api/decks", {
    headers,
    data: { title: `Bracket estimate ${randomUUID()}` },
  });
  expect(response.ok(), await response.text()).toBe(true);
  const { document } = await response.json();
  expect(document.version.preferences).not.toHaveProperty("bracketTarget");

  await page.goto(`/#decks/${document.deckId}`);
  await page.getByRole("button", { name: "Build mode", exact: true }).click();
  const stats = page.getByRole("region", { name: "Stats", exact: true });
  await page.getByRole("tab", { name: "Stats", exact: true }).press("Enter");
  await expect(stats).toContainText("No cards yet. Stats show as you add cards.");
  await expect(page.getByRole("region", { name: "Deck validation summary" })).not.toContainText("Bracket");
  await expect(stats.getByLabel("Your target")).toHaveCount(0);
  await expect(stats.getByText(/target|unset|provisional|unknown|ambiguous|not computed/i)).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);

  // A save that carries a target is refused and saves nothing.
  const saved = await (await page.request.get(`/api/decks/${document.deckId}`)).json();
  const refused = await page.request.post(`/api/decks/${document.deckId}/versions`, {
    headers,
    data: {
      expectedActiveVersionId: document.version.versionId,
      document: {
        ...saved.document,
        version: {
          ...saved.document.version,
          preferences: { ...saved.document.version.preferences, bracketTarget: { state: "set", value: 5 } },
        },
      },
    },
  });
  expect(refused.status()).toBe(400);
  const after = await (await page.request.get(`/api/decks/${document.deckId}`)).json();
  expect(after.document.version.revision).toBe(1);
  expect(after.document.version.preferences).not.toHaveProperty("bracketTarget");
});
