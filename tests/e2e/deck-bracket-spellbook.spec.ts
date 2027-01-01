import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { seedDeck } from "./build-seed.js";

const pins = {
  kit: { libSha256: "sha256:kit" },
  cardData: { sha256: "sha256:cards" },
  profile: { id: "commander", version: "1", hash: "sha256:profile" },
};

function bracket(twoCardComboCount?: number) {
  return {
    status: "ok",
    pins,
    bracket: {
      low: 3,
      high: 3,
      text: "3",
      verdict: { status: "unknown", unchecked: ["two-card combos"] },
      basis: "static rule checks only",
      unknowns: [],
      warpReasons: [],
      levels: [
        {
          number: 1,
          status: "possible",
          rules: [{ id: "game_changers", label: "Game Changers ≤ 0", status: "clear", detail: "none found" }],
        },
      ],
      gameChangers: [],
      ...(twoCardComboCount === undefined ? {} : { twoCardComboCount }),
      sources: [],
      firm: { bracket: 3, confidence: "medium", reasons: [], unchecked: ["two-card combos"] },
      rulesVersion: "wotc-brackets-2026-02-09",
    },
  };
}

test("deck bracket gains its Spellbook combo count when the switch is on", async ({ page }) => {
  const { deckId } = await seedDeck(page, `Bracket refresh ${randomUUID()}`);
  const bracketPath = `/api/decks/${deckId}/bracket`;
  let refreshes = 0;
  await page.route(`**${bracketPath}/refresh`, (route) => {
    refreshes += 1;
    return route.fulfill({ json: bracket(1) });
  });

  await page.goto(`/#decks/${deckId}`);
  await expect.poll(() => refreshes).toBe(1);
  await page.locator("button.deck-validation-bracket").click();
  const popover = page.locator(".deck-bracket-popover");
  await expect(popover).toContainText("Combos 1");
});

test("deck bracket stays unchecked when the Spellbook switch is off", async ({ page }) => {
  await page.addInitScript(() => window.localStorage.setItem("mtg-tool.spellbook-refresh.v1", "off"));
  const { deckId } = await seedDeck(page, `Bracket refresh off ${randomUUID()}`);
  const bracketPath = `/api/decks/${deckId}/bracket`;
  let refreshes = 0;
  await page.route(`**${bracketPath}/refresh`, (route) => {
    refreshes += 1;
    expect(route.request().postDataJSON().refreshSpellbook).toBe(false);
    return route.fulfill({ json: bracket() });
  });

  await page.goto(`/#decks/${deckId}`);
  await page.locator("button.deck-validation-bracket").click();
  const popover = page.locator(".deck-bracket-popover");
  await expect(popover).toContainText("Game Changers 0");
  await expect(popover).not.toContainText("Combos");
  expect(refreshes).toBe(1);
});

test("stored bracket is reused until a new deck version", async ({ page }) => {
  const { deckId } = await seedDeck(page, `Bracket reuse ${randomUUID()}`);
  const path = `/api/decks/${deckId}`;
  const stored = new Map<string, ReturnType<typeof bracket> & { bracketAt: string }>();
  let requests = 0;
  await page.route(`**${path}`, async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    const response = await route.fetch();
    const payload = await response.json();
    payload.document.checks.bracket = stored.get(payload.document.version.versionId) ?? null;
    return route.fulfill({ response, json: payload });
  });
  await page.route(`**${path}/bracket/refresh`, (route) => {
    requests++;
    const value = { ...bracket(), bracketAt: "2026-12-13T00:00:00.000Z" };
    stored.set(route.request().postDataJSON().versionId, value);
    return route.fulfill({ json: value });
  });
  await page.goto(`/#decks/${deckId}`);
  const label = page.locator(".deck-validation-bracket");
  await expect(label).toContainText("Bracket 3");
  expect(requests).toBe(1);
  await page.reload();
  await expect(label).toContainText("Bracket 3");
  expect(requests).toBe(1);
  const health = await (await page.request.get("/api/health")).json();
  const current = await (await page.request.get(path)).json();
  const response = await page.request.post(`${path}/versions`, {
    headers: { Origin: "http://127.0.0.1:4311", "x-mtg-tool-write-token": health.writeToken },
    data: {
      expectedActiveVersionId: current.document.version.versionId,
      expectedCatalogReview: current.catalogReview,
      document: { ...current.document, version: { ...current.document.version, title: "Edited bracket deck" } },
    },
  });
  expect(response.ok()).toBe(true);
  await page.reload();
  await expect(label).toContainText("Bracket 3");
  expect(requests).toBe(2);
});
