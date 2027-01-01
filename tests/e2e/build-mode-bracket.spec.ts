import { randomUUID } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { seedDeck } from "./build-seed.js";

/** Axe reads contrast from the live opacity; let the tab-name and details fades settle before scanning. */
async function settleDeckNameFade(page: Page) {
  const name = page.locator(".build-tabs-deck-name");
  if (!(await name.count())) return;
  await expect(name).toHaveClass(/is-visible/);
  await expect.poll(async () => Number(await name.evaluate((element) => getComputedStyle(element).opacity))).toBe(1);
  const details = page.locator(".build-tabs-details");
  if (await details.count()) {
    await expect
      .poll(async () => Number(await details.evaluate((element) => getComputedStyle(element).opacity)))
      .toBe(1);
  }
}

test("build-mode-bracket shows a missing-cache result in Stats @mobile", async ({ page }, testInfo) => {
  if (testInfo.project.name !== "chromium-mobile") await page.setViewportSize({ width: 1280, height: 800 });
  const { deckId } = await seedDeck(page, `Builder bracket ${randomUUID()}`);
  const { document } = await (await page.request.get(`/api/decks/${deckId}`)).json();
  const bracketPath = `/api/decks/${deckId}/bracket`;
  await page.route(`**${bracketPath}/refresh`, (route) => route.fulfill({ json: { status: "missing-card-cache" } }));
  const bracketRequests: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname === `${bracketPath}/refresh`) bracketRequests.push(request.postDataJSON().versionId);
  });

  await page.goto(`/#decks/${deckId}`);
  await page.getByRole("button", { name: "Build mode", exact: true }).click();
  await page.getByRole("tab", { name: "Stats", exact: true }).press("Enter");
  const bracket = page.getByRole("region", { name: "Bracket", exact: true });
  const missing = bracket.getByText("Bracket could not be loaded.", { exact: true });
  await expect(missing).toBeVisible();
  await expect(missing).toHaveCount(1);
  await expect(page.getByRole("region", { name: "Deck validation summary" })).not.toContainText("Bracket");
  expect(bracketRequests.length).toBeGreaterThan(0);
  expect(bracketRequests.every((versionId) => versionId === document.version.versionId)).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await settleDeckNameFade(page);
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
});

test("build-mode-bracket shows the estimate, win turn and rules in Stats @mobile", async ({ page }, testInfo) => {
  if (testInfo.project.name !== "chromium-mobile") await page.setViewportSize({ width: 1280, height: 800 });
  const { deckId } = await seedDeck(page, `Builder bracket readout ${randomUUID()}`);
  await page.route(`**/api/decks/${deckId}/bracket/refresh`, (route) =>
    route.fulfill({
      json: {
        status: "ok",
        pins: {
          kit: { libSha256: "sha256:kit" },
          cardData: { sha256: "sha256:cards" },
          profile: { id: "commander", version: "1", hash: "sha256:profile" },
        },
        bracket: {
          low: 1,
          high: 4,
          text: "1–4",
          verdict: { status: "unknown", unchecked: ["two-card combos"] },
          basis: "static rule checks only",
          unknowns: [],
          warpReasons: [],
          levels: [
            {
              number: 1,
              status: "flagged",
              rules: [
                { id: "game_changers", label: "Game Changers ≤ 0", status: "flagged", detail: "1 known, cap 0" },
                { id: "mass_land_denial", label: "mass land denial", status: "clear", detail: "none found" },
                { id: "extra_turns", label: "extra turns", status: "flagged", detail: "Time Warp" },
                {
                  id: "two_card_combos",
                  label: "two-card combos",
                  status: "clear",
                  detail: "no relevant cheap or two-card combo found",
                },
              ],
            },
          ],
          gameChangers: [{ name: "Fierce Guardianship", quantity: 1 }],
          extraTurnCount: 1,
          twoCardComboCount: 1,
          why: ["It plays a Game Changer. Brackets 1 and 2 allow none, bracket 3 allows up to three."],
          combos: [{ cards: ["Forest", "Fierce Guardianship"], result: "endless mana" }],
          sources: [],
          firm: {
            bracket: 3,
            confidence: "medium",
            reasons: ["Game Changers ≤ 0: 1 known, cap 0"],
            unchecked: ["two-card combos"],
          },
          rulesVersion: "wotc-brackets-2026-02-09",
          winTurn: {
            model: "win-turn-v1",
            calibrated: false,
            turn: 8,
            early: 6,
            late: 10,
            confidence: "medium",
            missing: [],
            components: [
              { signal: "tutors", turns: -0.4, detail: "2 tutor(s)" },
              { signal: "extra turns", turns: -0.3, detail: "1 extra-turn card(s)" },
            ],
          },
        },
      },
    }),
  );

  await page.goto(`/#decks/${deckId}`);
  await page.getByRole("button", { name: "Build mode", exact: true }).click();
  await page.getByRole("tab", { name: "Stats", exact: true }).click();
  const stats = page.getByRole("region", { name: "Stats", exact: true });
  const bracket = stats.getByRole("region", { name: "Bracket", exact: true });
  await expect(bracket).toContainText("Bracket 3");
  // One ramp for every mention: the header number and the Stats badge resolve to the same --bracket-3 colour.
  const colours = await page.evaluate(() => {
    const ramp = document.createElement("span");
    ramp.style.color = getComputedStyle(document.documentElement).getPropertyValue("--bracket-3").trim();
    document.body.append(ramp);
    const expected = getComputedStyle(ramp).color;
    ramp.remove();
    const read = (selector: string) => getComputedStyle(document.querySelector(selector)!).color;
    return {
      expected,
      header: read(".deck-validation-bracket"),
      badge: read("#build-stats-bracket .build-bracket-badge"),
    };
  });
  expect(colours.header).toBe(colours.expected);
  expect(colours.badge).toBe(colours.expected);
  await expect(bracket.getByRole("img", { name: /^Wins around turn 8/ })).toBeVisible();
  await expect(bracket).toContainText("This deck: turn 8");
  await expect(bracket).toContainText("Why Bracket 3");
  await expect(bracket).toContainText("It plays a Game Changer. Brackets 1 and 2 allow none");
  const rules = stats.getByRole("region", { name: "What sets the bracket" });
  await expect(rules.locator(".build-bracket-count-line")).toHaveText([
    "Game Changers - 1",
    "Tutors - 2",
    "Fast mana - 0",
    "Combos - 1",
    "Extra turns - 1",
  ]);
  await rules.getByText("Combos - 1", { exact: true }).click();
  await expect(rules.locator('[data-count="Combos"] li')).toHaveText("Forest + Fierce Guardianship: endless mana");
  await expect(rules.locator(".deck-stats-bars")).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Deck validation summary" })).toContainText("Bracket 3");
  await expect(bracket).not.toContainText(/known, cap|target|unset|unknown|provisional|ambiguous|confidence/i);
  await expect(rules).not.toContainText(/target|unset|unknown|provisional|ambiguous|confidence/i);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await settleDeckNameFade(page);
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
  // The plain rows share the x where an expandable row's summary text starts.
  const rowTextLeft = (selector: string) =>
    rules.locator(selector).evaluate((element) => {
      const range = document.createRange();
      range.selectNodeContents(element);
      return range.getBoundingClientRect().left;
    });
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 800 });
    const [summaryLeft, plainLeft] = await Promise.all([
      rowTextLeft('[data-count="Game Changers"] summary'),
      rowTextLeft('[data-count="Extra turns"] .build-bracket-count-line'),
    ]);
    expect(Math.abs(summaryLeft - plainLeft), `bracket row text x at ${width}px`).toBeLessThanOrEqual(1);
  }
});
