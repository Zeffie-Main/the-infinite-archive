import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

const book = {
  effectiveDate: "2026-11-06",
  sections: [
    {
      number: "1",
      title: "Game Concepts",
      topics: [
        {
          number: "100",
          title: "General",
          rules: [
            {
              number: "100.1",
              text: "These rules apply. See rule 702.19, rule 207.2c and section 7.",
              examples: ["An example mentions rule 702.19b."],
            },
            { number: "100.2", text: "A creature with forest walk can be blocked.", examples: [] },
          ],
        },
        {
          number: "101",
          title: "The Magic Golden Rules",
          rules: [{ number: "101.1", text: "Cards take precedence.", examples: [] }],
        },
      ],
    },
    {
      number: "2",
      title: "Parts of a Card",
      topics: [
        {
          number: "207",
          title: "Text Box",
          rules: [{ number: "207.2c", text: "Text box text.", examples: [] }],
        },
      ],
    },
    {
      number: "7",
      title: "Additional Rules",
      topics: [
        {
          number: "702",
          title: "Keyword Abilities",
          rules: [
            { number: "702.19", text: "This is a keyword ability. See rule 207.2c.", examples: [] },
            { number: "702.19b", text: "A subrule about flying.", examples: [] },
          ],
        },
        {
          number: "704",
          title: "State-Based Actions",
          rules: [{ number: "704.5aa", text: "Two letters in a subrule.", examples: [] }],
        },
      ],
    },
  ],
  glossary: [
    { term: "Abandon", text: "A definition. See rule 100.1." },
    { term: "Ability", text: "A kind of ability." },
    { term: "Forest walk", text: "A forest walk ability. See section 7." },
  ],
};

test("rule book downloads, opens topics, follows links, searches and returns with Back", async ({ page }) => {
  let downloaded = false;
  await page.route("**/api/rule-book", (route) =>
    route.fulfill({
      json: downloaded ? { state: "ready", downloadedAt: "2026-12-29T12:00:00.000Z", book } : { state: "missing" },
    }),
  );
  await page.route("**/api/rule-book/status", (route) =>
    route.fulfill({
      json: downloaded
        ? { state: "ready", effectiveDate: "2026-11-06", downloadedAt: "2026-12-29T12:00:00.000Z" }
        : { state: "missing" },
    }),
  );
  await page.route("**/api/rule-book/download", (route) => {
    downloaded = true;
    return route.fulfill({
      json: { state: "ready", downloadedAt: "2026-12-29T12:00:00.000Z", book, changed: true },
    });
  });

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/#rule-book");
  await expect(page.getByRole("heading", { name: "Rule book", exact: true })).toBeVisible();
  await expect(page.getByText("Wizards' official rules, about 1 MB. After this they work offline.")).toBeVisible();
  await page.getByRole("button", { name: "Download the rule book", exact: true }).click();
  await expect(page.getByText("Rules from November 6, 2026.")).toBeVisible();
  await expect(page.getByRole("heading", { name: "100 General", exact: true })).toBeVisible();
  expect(await page.evaluate(() => window.location.hash)).toBe("#rule-book");

  await page.getByRole("button", { name: "7. Additional Rules", exact: true }).click();
  await expect(page).toHaveURL(/#rule-book\/702$/);
  await expect(page.getByRole("heading", { name: "702 Keyword Abilities", exact: true })).toBeVisible();
  await expect(page.locator('[data-rule-number="702.19"]')).toBeVisible();

  await page.getByRole("link", { name: "207.2c", exact: true }).first().click();
  await expect(page).toHaveURL(/#rule-book\/207\.2c$/);
  const linked = page.locator('[data-rule-number="207.2c"]');
  await expect(linked).toBeVisible();
  await expect(linked).toHaveClass(/rule-book-target/);
  await expect(linked).toBeFocused();

  await page.goBack();
  await expect(page).toHaveURL(/#rule-book\/702$/);
  await expect(page.getByRole("heading", { name: "702 Keyword Abilities", exact: true })).toBeVisible();

  const search = page.getByRole("searchbox", { name: "Search the rules", exact: true });
  await search.fill("forest walk");
  await search.press("Enter");
  await expect(page.getByText("2 results", { exact: true })).toBeVisible();
  await expect(page.locator(".rule-book-result")).toHaveCount(2);
  await expect(page.locator(".rule-book-result mark").first()).toContainText(/forest/i);
  await page.locator(".rule-book-result-link").first().click();
  await expect(page).toHaveURL(/#rule-book\/100\.2$/);
  await expect(page.locator('[data-rule-number="100.2"]')).toBeVisible();

  const accessibility = await new AxeBuilder({ page }).include(".rule-book-screen").analyze();
  expect(
    accessibility.violations.filter((violation) => violation.impact === "critical" || violation.impact === "serious"),
  ).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(
    true,
  );
});
