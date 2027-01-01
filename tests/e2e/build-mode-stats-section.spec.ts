import { randomUUID } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { seedDeck } from "./build-seed.js";
import type { DeckEntryCatalogFactsResponse } from "../../packages/shared/src/index.js";

const pins = {
  kit: { libSha256: "sha256:kit" },
  cardData: { sha256: "sha256:cards" },
  profile: { id: "commander", version: "1", hash: "sha256:profile" },
};
const bracket = {
  status: "ok",
  pins,
  bracket: {
    low: 3,
    high: 3,
    text: "3",
    verdict: { status: "known", unchecked: [] },
    basis: "static rule checks",
    unknowns: [],
    warpReasons: [],
    levels: [
      {
        number: 3,
        status: "confirmed",
        rules: [
          { id: "game_changers", label: "Game Changers ≤ 3", status: "within_cap", detail: "1 within cap" },
          { id: "mass_land_denial", label: "mass land denial", status: "clear", detail: "none found" },
          { id: "extra_turns", label: "extra turns", status: "clear", detail: "1 tagged copy" },
        ],
      },
    ],
    gameChangers: [{ name: "Fixture Art 01", quantity: 1 }],
    countCards: { tutors: ["Fixture Art 02", "Fixture Art 03"], fastMana: [] },
    why: ["It plays a Game Changer. Brackets 1 and 2 allow none, bracket 3 allows up to three."],
    sources: [],
    firm: { bracket: 3, confidence: "high", reasons: ["Game Changers ≤ 3: 1 within cap"], unchecked: [] },
    winTurn: {
      model: "win-turn-v1",
      calibrated: false,
      turn: 8,
      early: 6,
      late: 10,
      confidence: "medium",
      missing: [],
      components: [{ signal: "tutors", turns: -0.4, detail: "2 tutor(s)" }],
    },
  },
};
const mana = {
  status: "ok",
  pins,
  ledger: {
    colors: { G: { landSources: 8, lands: [], fetches: [], early: [], restricted: [] } },
    by_cast_turn: { G: { 1: { cards: [], checked: 2, on_time: 2 } } },
    target: 0.9,
    model: "on the play, no mulligan",
    identityKnown: true,
    inputNames: {},
    unknownNames: [],
    conditionalSources: [],
    unclassifiedSources: [],
    unclassifiedDemand: [],
  },
};

/** Cards plus the mocked kit results; the short window makes the Stats section need a scroll. */
async function openBuild(
  page: Page,
  title: string,
  withPrice = false,
  manaResult: unknown = mana,
  drawResult?: unknown,
  pipsResult?: unknown,
) {
  await page.setViewportSize({ width: 1280, height: 500 });
  const { deckId } = await seedDeck(page, title, 3);
  await page.route(`**/api/decks/${deckId}/bracket/refresh`, (route) => route.fulfill({ json: bracket }));
  await page.route(`**/api/decks/${deckId}/mana?*`, (route) => route.fulfill({ json: manaResult }));
  if (drawResult)
    await page.route(`**/api/decks/${deckId}/draw-consistency?*`, (route) => route.fulfill({ json: drawResult }));
  if (pipsResult)
    await page.route(`**/api/decks/${deckId}/mana-pips?*`, (route) => route.fulfill({ json: pipsResult }));
  await page.route("**/api/decks/*/versions/*/facts", async (route) => {
    const response = await route.fetch();
    const body: DeckEntryCatalogFactsResponse = await response.json();
    // The authored art fixture has no mana value; supply one known bucket.
    body.facts = body.facts.map((fact) => ({ ...fact, manaValue: { state: "known", value: 2 } }));
    if (withPrice)
      body.priceSummary = { state: "complete", amount: "12.50", currency: "USD", pricedQuantity: 4, totalQuantity: 4 };
    await route.fulfill({ response, json: body });
  });
  await page.goto(`/#decks/${deckId}`);
  await page.getByRole("button", { name: "Build mode", exact: true }).click();
  return deckId;
}

const tab = (page: Page, name: string) => page.getByRole("tab", { name, exact: true });
const statsSection = (page: Page) => page.getByRole("region", { name: "Stats", exact: true });
const cardsRegion = (page: Page) => page.getByRole("region", { name: "Cards", exact: true });
const scrollY = (page: Page) => page.evaluate(() => window.scrollY);

test("build-mode stats: draw consistency shows figures and assumptions @mobile", async ({ page }, testInfo) => {
  await openBuild(page, `Draw odds ${randomUUID()}`, false, mana, {
    state: "known",
    pins,
    assumptions: ["40-card library, 7-card opener, a draw each turn starting on turn 1, no mulligans"],
    keepableOpener: 0.68,
    threeLandsByTurnThree: 0.8,
    averageLandsInOpener: 2.45,
  });
  if (testInfo.project.name === "chromium-mobile") await page.setViewportSize({ width: 390, height: 500 });
  await tab(page, "Stats").click();
  const panel = statsSection(page).getByRole("region", { name: "Draw consistency" });
  await panel.scrollIntoViewIfNeeded();
  await expect(panel).toBeInViewport();
  await expect(panel.getByRole("listitem")).toHaveText([
    "2–4 lands in opener 68%",
    "3 lands by turn 3 80%",
    "Average lands in opener 2.45",
  ]);
  await expect(panel).toContainText("7-card opener");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test("build-mode stats: mana pips and sources show firm counts and the cards left out @mobile", async ({
  page,
}, testInfo) => {
  const zeros = { W: 0, U: 0, B: 0, R: 0, G: 0 };
  await openBuild(page, `Mana pips ${randomUUID()}`, false, mana, undefined, {
    state: "known",
    pips: { ...zeros, W: 4, B: 1, G: 2 },
    hybridPips: [{ colors: "W/U", count: 2 }],
    phyrexianPips: { ...zeros, B: 1 },
    sources: { ...zeros, W: 5, U: 6, B: 1, G: 5 },
    lands: { untapped: 5, tapped: 2, conditional: 2, unknown: 0 },
    notCounted: { count: 2, names: ["Fixture Missing", "Odd Rock"] },
  });
  if (testInfo.project.name === "chromium-mobile") await page.setViewportSize({ width: 390, height: 500 });
  await tab(page, "Stats").click();
  const panel = statsSection(page).getByRole("region", { name: "Mana pips and sources" });
  await panel.scrollIntoViewIfNeeded();
  await expect(panel).toBeInViewport();
  await expect(panel.getByRole("listitem")).toHaveText([
    "White 4 pips · 5 sources",
    "Blue 0 pips · 6 sources",
    "Black 1 pip · 1 source",
    "Green 2 pips · 5 sources",
    "Hybrid W/U 2 pips",
    "Phyrexian Black 1 pip",
  ]);
  const notCounted = panel.locator("details");
  await expect(notCounted.locator("summary")).toHaveText("2 cards not counted");
  await notCounted.locator("summary").click();
  await expect(notCounted.getByRole("listitem")).toHaveText(["Fixture Missing", "Odd Rock"]);
  await expect(panel).toContainText("Lands: 5 untapped · 2 tapped · 2 conditional");
  await expect(panel).toContainText("lands and rocks that produce them");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

/** The tabs keep the bar's left edge and the deck name sits directly after them. */
async function expectTabsBeforeName(page: Page, name: Locator) {
  const bar = page.locator(".build-tabs");
  const tabs = bar.locator(".build-tabs-list");
  expect(await bar.evaluate((element) => [...element.children].map((child) => child.className.split(" ")[0]))).toEqual([
    "build-tabs-list",
    "build-tabs-deck-name",
    "build-tabs-details",
  ]);
  const [barBox, tabsBox] = await Promise.all([bar.boundingBox(), tabs.boundingBox()]);
  expect(Math.abs(barBox!.x - tabsBox!.x)).toBeLessThanOrEqual(1);
  const nameBox = await name.boundingBox();
  expect(nameBox!.x).toBeGreaterThanOrEqual(tabsBox!.x + tabsBox!.width - 1);
}

test("build-mode stats: a tab click scrolls to the section and focuses it @mobile", async ({ page }, testInfo) => {
  const mobile = testInfo.project.name === "chromium-mobile";
  await openBuild(page, `Stats tabs ${randomUUID()}`);
  if (mobile) await page.setViewportSize({ width: 390, height: 500 });
  await expect(tab(page, "Cards")).toHaveAttribute("aria-selected", "true");
  await expect(statsSection(page).getByRole("heading", { name: "Mana curve" })).toBeAttached();
  await tab(page, "Stats").click();
  await expect.poll(() => scrollY(page)).toBeGreaterThan(0);
  await expect(statsSection(page)).toBeFocused();
  await expect(tab(page, "Stats")).toHaveAttribute("aria-selected", "true");
  await expect(statsSection(page).getByRole("heading", { name: "Stats", exact: true })).toBeInViewport();
  await tab(page, "Cards").click();
  await expect(cardsRegion(page)).toBeFocused();
  await expect(cardsRegion(page)).toBeInViewport();
  await expect(tab(page, "Cards")).toHaveAttribute("aria-selected", "true");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  for (const selector of [".build-tabs-deck-name", ".build-tabs-details"]) {
    const faded = page.locator(selector);
    await expect.poll(() => faded.evaluate((element) => getComputedStyle(element).opacity)).toMatch(/^(0|1)$/);
  }
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
});

test("build-mode stats: scrolling moves the active tab, and the tab row stays pinned", async ({ page }) => {
  await openBuild(page, `Stats scroll ${randomUUID()}`);
  await page.evaluate(() => window.scrollTo({ top: document.documentElement.scrollHeight, behavior: "instant" }));
  await expect(tab(page, "Stats")).toHaveAttribute("aria-selected", "true");
  await expect(tab(page, "Stats")).toBeInViewport();
  await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
  await expect(tab(page, "Cards")).toHaveAttribute("aria-selected", "true");
});

test("build-mode stats: arrow keys move between tabs and Enter or Space activates", async ({ page }) => {
  await openBuild(page, `Stats keys ${randomUUID()}`);
  // Content above the tabs is still loading here, so focusing the first tab may itself scroll it into view.
  await expect(statsSection(page).getByText("Coverage target: 90% on time.")).toBeVisible();
  await tab(page, "Cards").focus();
  const before = await scrollY(page);
  await page.keyboard.press("ArrowRight");
  await expect(tab(page, "Stats")).toBeFocused();
  await expect(tab(page, "Cards")).toHaveAttribute("aria-selected", "true");
  expect(await scrollY(page)).toBe(before);
  await page.keyboard.press("Enter");
  await expect(statsSection(page)).toBeFocused();
  await expect.poll(() => scrollY(page)).toBeGreaterThan(before);
  await tab(page, "Stats").focus();
  await page.keyboard.press("ArrowLeft");
  await expect(tab(page, "Cards")).toBeFocused();
  await page.keyboard.press("Space");
  await expect(cardsRegion(page)).toBeFocused();
  await expect(cardsRegion(page)).toBeInViewport();
});

test("build-mode stats: the tab bar shows the deck name only after the title scrolls away @mobile", async ({
  page,
}) => {
  const title = `Stats name ${"A very long deck name ".repeat(4)}${randomUUID()}`;
  await openBuild(page, title);
  await page.setViewportSize({ width: 390, height: 500 });
  const name = page.locator(".build-tabs-deck-name");
  const bar = page.locator(".build-tabs");
  await expect(name).toHaveAttribute("aria-hidden", "true");
  await expect(name).not.toHaveClass(/is-visible/);
  await expect(name).toBeHidden();
  const height = await bar.evaluate((element) => element.getBoundingClientRect().height);
  await tab(page, "Stats").click();
  await expect(name).toHaveClass(/is-visible/);
  await expect(name).toHaveAttribute("aria-hidden", "false");
  await expect(name).toBeVisible();
  await expect(name).toHaveText(title);
  await expect(name).toHaveAttribute("title", title);
  await expectTabsBeforeName(page, name);
  expect(await name.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(true);
  expect(await bar.evaluate((element) => element.getBoundingClientRect().height)).toBe(height);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(await bar.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
});

test("build-mode stats: reduced motion jumps without animating", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await openBuild(page, `Stats motion ${randomUUID()}`);
  await tab(page, "Stats").click();
  expect(await scrollY(page)).toBeGreaterThan(0);
});

test("build-mode stats: the panels follow the decided order with firm values", async ({ page }) => {
  const title = `Stats panels ${randomUUID()}`;
  await openBuild(page, title);
  const section = statsSection(page);
  const bar = page.locator(".build-tabs");
  const name = page.locator(".build-tabs-deck-name");
  await expect(name).toHaveAttribute("aria-hidden", "true");
  await expect(name).not.toHaveClass(/is-visible/);
  await expect(bar).not.toContainText(title, { useInnerText: true });
  await expect(section.getByRole("heading")).toHaveText([
    "Stats",
    "Bracket",
    "Why Bracket 3",
    "What sets the bracket",
    "Mana",
    "Summary",
    "Mana curve",
    "Colors",
    "Types",
    "Creature lean",
  ]);
  await expect(section).toContainText("Bracket 3");
  await expect(section).toContainText("This deck: turn 8");
  await expect(section).toContainText("Game Changers - 1");
  await expect(section).toContainText("Tutors - 2");
  await expect(section).toContainText("Green 8 sources · 2 of 2 on time");
  await expect(section).toContainText("4 cards");
  await expect(section.getByTitle("4 nonland cards at mana value 2", { exact: true })).toBeAttached();
  await tab(page, "Stats").click();
  await expect(name).toHaveClass(/is-visible/);
  await expect(name).toHaveAttribute("aria-hidden", "false");
  await expect(name).toBeVisible();
  await expect(name).toHaveText(title);
  await expect(bar).toContainText(title);
  await expectTabsBeforeName(page, name);
  expect(await bar.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
  const manaBox = section.getByRole("region", { name: "Mana", exact: true });
  await expect(manaBox.getByRole("img", { name: "Mana coverage: Green 8 sources · 2 of 2 on time" })).toBeVisible();
  await expect(manaBox.locator(".deck-stats-bar-fill")).toHaveAttribute("style", /width: 100%/);
  expect(
    await manaBox.evaluate((box) => {
      const weight = (selector: string) => getComputedStyle(box.querySelector(selector)!).fontWeight;
      return [weight(".deck-stats-bar-name"), weight(".deck-stats-bar-value")];
    }),
  ).toEqual(["400", "400"]);
  const leanBox = section.getByRole("region", { name: "Creature lean", exact: true });
  await expect(leanBox.getByRole("img", { name: /^Creature lean: / })).toBeVisible();
  const rulesBox = section.getByRole("region", { name: "What sets the bracket", exact: true });
  await expect(rulesBox.locator(".build-bracket-count-line")).toHaveText([
    "Game Changers - 1",
    "Tutors - 2",
    "Fast mana - 0",
  ]);
  const tutors = rulesBox.locator('[data-count="Tutors"]');
  await expect(tutors.locator("details")).not.toHaveAttribute("open");
  await tutors.locator("summary").click();
  await expect(tutors.locator("details")).toHaveAttribute("open");
  const namesList = tutors.locator("ul.build-bracket-count-names");
  await expect(namesList).toHaveCount(1);
  await expect(namesList.locator("li")).toHaveCount(2);
  expect(await namesList.evaluate((list) => getComputedStyle(list).listStyleType)).toBe("disc");
  const names = tutors.getByRole("button", { name: "Fixture Art 02", exact: true });
  await expect(names).toBeVisible();
  await expect(names).toHaveClass(/build-name-link/);
  await expect(names).not.toHaveClass(/secondary-button/);
  await expect(tutors.getByRole("button", { name: "Fixture Art 03", exact: true })).toBeVisible();
  await expect(rulesBox.locator('[data-count="Fast mana"] details')).toHaveCount(0);
  await expect(rulesBox.locator(".deck-stats-bars")).toHaveCount(0);
  expect(
    await rulesBox.evaluate((box) => {
      const weight = (selector: string) => getComputedStyle(box.querySelector(selector)!).fontWeight;
      return [weight(".build-bracket-count-line"), weight("h2")];
    }),
  ).toEqual(["400", "600"]);
});

test("build-mode stats: the listed boxes carry one subtitle and the charts carry none @mobile", async ({ page }) => {
  await openBuild(page, `Stats subtitles ${randomUUID()}`, true);
  const section = statsSection(page);
  const box = (title: string) =>
    section.locator(".build-stats-panel").filter({ has: page.getByRole("heading", { name: title, exact: true }) });
  for (const [title, subtitle] of [
    ["Bracket", "The bracket your cards put you in."],
    ["What sets the bracket", "The cards and rules behind it."],
    ["Mana", "Whether your colors arrive on time."],
    ["Creature lean", "The creature types you run most."],
    ["Price", "What the cards cost today."],
  ] as const) {
    await expect(box(title), title).toHaveCount(1);
    await expect(box(title).locator(".build-stats-subtitle"), title).toHaveCount(1);
    await expect(box(title).locator(".build-stats-subtitle"), title).toHaveText(subtitle);
  }
  await expect(section).toContainText("$12.50");
  for (const title of ["Summary", "Mana curve", "Colors", "Types"]) {
    await expect(box(title), title).toHaveCount(1);
    await expect(box(title).locator(".build-stats-subtitle"), title).toHaveCount(0);
  }
});

test("build-mode stats: incomplete mana shows no Mana box or chart", async ({ page }) => {
  await openBuild(page, `Stats mana gap ${randomUUID()}`, false, {
    ...mana,
    ledger: { ...mana.ledger, unknownNames: ["Fixture Missing"] },
  });
  const section = statsSection(page);
  await expect(section.getByRole("heading", { name: "Mana", exact: true })).toHaveCount(0);
  await expect(section.getByRole("img", { name: /^Mana coverage:/ })).toHaveCount(0);
});

test("build-mode stats: a deck with no cards shows the empty state, not zeros", async ({ page }) => {
  const health = await (await page.request.get("/api/health")).json();
  const created = await page.request.post("/api/decks", {
    headers: { Origin: "http://127.0.0.1:4311", "x-mtg-tool-write-token": health.writeToken },
    data: { title: `Stats empty ${randomUUID()}` },
  });
  expect(created.ok(), await created.text()).toBe(true);
  await page.goto(`/#decks/${(await created.json()).document.deckId}`);
  await expect(page.getByRole("tablist")).toHaveCount(0);
  await page.getByRole("button", { name: "Build mode", exact: true }).click();
  await expect(page.getByRole("tablist", { name: "Build sections" })).toBeVisible();
  const section = statsSection(page);
  await expect(section).toContainText("No cards yet");
  await expect(section.getByRole("heading")).toHaveText(["Stats"]);
  await expect(section.getByText(/\b0\b/)).toHaveCount(0);
  await expect(section.locator(".deck-stats-bars")).toHaveCount(0);
});

test("build-mode stats: the bracket popover link lands in the Bracket panel", async ({ page }) => {
  await openBuild(page, `Stats link ${randomUUID()}`);
  await page.getByRole("button", { name: "Bracket 3", exact: true }).click();
  await page.getByRole("button", { name: "View full analysis" }).click();
  await expect(statsSection(page).getByRole("heading", { name: "Bracket", exact: true })).toBeFocused();
  await expect(statsSection(page).getByRole("heading", { name: "Bracket", exact: true })).toBeInViewport();
  await expect(tab(page, "Stats")).toHaveAttribute("aria-selected", "true");
});
