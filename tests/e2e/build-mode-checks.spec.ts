import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";

// Checks, precon tuning and table fit are dev-server only (#1103); the built app must not expose them.
test("build-mode-checks keeps Checks, precon tuning and table fit out of the built app @mobile", async ({
  page,
}, testInfo) => {
  if (testInfo.project.name !== "chromium-mobile") await page.setViewportSize({ width: 1280, height: 800 });
  const health = await (await page.request.get("/api/health")).json();
  const response = await page.request.post("/api/decks", {
    headers: { Origin: "http://127.0.0.1:4311", "x-mtg-tool-write-token": health.writeToken },
    data: { title: `Builder checks ${randomUUID()}` },
  });
  expect(response.ok(), await response.text()).toBe(true);
  const { document } = await response.json();
  const requested: string[] = [];
  const errors: string[] = [];
  page.on("request", (request) => requested.push(new URL(request.url()).pathname));
  page.on("pageerror", (error) => errors.push(error.message));

  await page.goto(`/#decks/${document.deckId}`);
  await page.getByRole("button", { name: "Build mode", exact: true }).click();
  await page.getByRole("tab", { name: "Stats", exact: true }).click();
  await expect(page.getByRole("region", { name: "Stats", exact: true })).toBeFocused();
  await expect(page.getByRole("button", { name: /^Checks\b/ })).toHaveCount(0);
  await expect(page.getByText(/Precon tuning|Table fit|Data gaps/)).toHaveCount(0);
  expect(requested.filter((path) => /\/(checks|table-fit)$/.test(path))).toEqual([]);
  expect(errors).toEqual([]);
});
