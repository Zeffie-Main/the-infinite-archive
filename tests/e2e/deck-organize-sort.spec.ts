import { randomUUID } from "node:crypto";
import { expect, type Page, test } from "@playwright/test";
import type { DeckEntryCatalogFactsResponse } from "../../packages/shared/src/index.js";

// One deck proves both cases (#1336): creatures in four colours for
// Group by type + Sort by colors, and four card types in one colour for the reverse.
const authored = {
  "Fixture Art 01": { type: "Creature", colors: ["G"] },
  "Fixture Art 02": { type: "Creature", colors: ["U"] },
  "Fixture Art 03": { type: "Creature", colors: [] },
  "Fixture Art 04": { type: "Creature", colors: ["W", "U"] },
  "Fixture Art 05": { type: "Instant", colors: ["G"] },
  "Fixture Art 06": { type: "Sorcery", colors: ["G"] },
  "Fixture Art 07": { type: "Artifact", colors: ["G"] },
} as const;

const names = Object.keys(authored) as (keyof typeof authored)[];

async function seedDeck(page: Page, title: string, extraEntries = 0) {
  const health = await (await page.request.get("/api/health")).json();
  const headers = { Origin: "http://127.0.0.1:4311", "x-mtg-tool-write-token": health.writeToken };
  const created = await page.request.post("/api/decks", { headers, data: { title } });
  expect(created.ok(), await created.text()).toBe(true);
  const { document, catalogReview } = await created.json();
  const baseEntries = names.map((name, index) => ({
    board: "mainboard" as const,
    entryId: randomUUID(),
    name,
    quantity: 1,
    identity: { state: "known" as const, oracleId: `40000000-0000-4000-8000-00000000000${index + 1}` },
    printing: {
      state: "printing" as const,
      printingId: `30000000-0000-4000-8000-00000000000${index + 1}`,
      finish: { state: "exact" as const, value: "nonfoil" },
    },
  }));
  // Extra filler rows keep the page taller than the viewport for sticky-position specs.
  const entries = [
    ...baseEntries,
    ...Array.from({ length: extraEntries }, (_, index) => ({
      ...baseEntries[index % baseEntries.length]!,
      entryId: randomUUID(),
      name: `Scroll Fixture ${index}`,
    })),
  ];
  const saved = await page.request.post(`/api/decks/${document.deckId}/versions`, {
    headers,
    data: {
      expectedActiveVersionId: document.version.versionId,
      expectedCatalogReview: catalogReview,
      document: { ...document, version: { ...document.version, entries } },
    },
  });
  expect(saved.ok(), await saved.text()).toBe(true);
  const byName = new Map<string, string>(entries.map((entry) => [entry.name, entry.entryId]));
  await page.route("**/api/decks/*/versions/*/facts", async (route) => {
    const response = await route.fetch();
    const body: DeckEntryCatalogFactsResponse = await response.json();
    const entryNames = new Map<string, string>(entries.map((entry) => [entry.entryId, entry.name]));
    body.facts = body.facts.map((fact) => {
      const name = entryNames.get(fact.entryId) ?? "Fixture Art 01";
      const card = authored[name as keyof typeof authored] ?? authored["Fixture Art 01"];
      return {
        ...fact,
        type: { state: "known", value: card.type },
        colors: { state: "known", value: [...card.colors] },
      };
    });
    await route.fulfill({ response, json: body });
  });
  return { deckId: document.deckId as string, byName };
}

const organize = (page: Page) => page.getByRole("button", { name: "Sort, filter, and group cards" });
const control = (page: Page, label: string) =>
  page.locator("#deck-factual-controls label", { hasText: label }).locator("select");

/** Entry IDs in rendered order, filtered to the group under test (name order is irrelevant). */
async function renderedIds(page: Page, expected: string[]): Promise<string[]> {
  const ids = await page
    .locator('section[aria-label="Mainboard"] [data-entry-id]')
    .evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-entry-id")));
  return ids.filter((id): id is string => id !== null && expected.includes(id));
}

test("deck organize: sort applies inside each group in list, columns and stacks @mobile", async ({
  page,
}, testInfo) => {
  const { deckId, byName } = await seedDeck(page, `Organize sort ${testInfo.project.name} ${Date.now().toString(36)}`);
  const id = (name: keyof typeof authored) => byName.get(name)!;
  await page.goto(`/#decks/${deckId}`);
  await organize(page).click();

  const assertOrder = async (expected: (keyof typeof authored)[]) =>
    await expect.poll(() => renderedIds(page, expected.map(id))).toEqual(expected.map(id));

  // The first case: Group by type + Sort by colors. Colorless first, then U, G and
  // the multicolour wheel; alphabetical order would be 01, 02, 03, 04.
  await control(page, "Group by").selectOption("type");
  await control(page, "Sort by").selectOption("colors");
  await control(page, "Direction").selectOption("asc");
  await expect(page.locator(".deck-group-label-value").filter({ hasText: "Creature" })).toBeVisible();
  await assertOrder(["Fixture Art 03", "Fixture Art 02", "Fixture Art 01", "Fixture Art 04"]);
  await control(page, "Direction").selectOption("desc");
  await assertOrder(["Fixture Art 04", "Fixture Art 01", "Fixture Art 02", "Fixture Art 03"]);

  // Columns renders the same grouped rows; the inline sort must reach it too.
  await page.getByRole("button", { name: "Columns", exact: true }).click();
  await organize(page).click();
  await control(page, "Direction").selectOption("asc");
  await assertOrder(["Fixture Art 03", "Fixture Art 02", "Fixture Art 01", "Fixture Art 04"]);

  // The second case: Group by colors + Sort by type. The green group must show
  // Creature, Instant, Sorcery, Artifact rather than type-name alphabetical order.
  await control(page, "Group by").selectOption("colors");
  await control(page, "Sort by").selectOption("type");
  await control(page, "Direction").selectOption("asc");
  await expect(page.locator(".deck-group-label-value").filter({ hasText: "Green" })).toBeVisible();
  const green = ["Fixture Art 01", "Fixture Art 05", "Fixture Art 06", "Fixture Art 07"] as const;
  await assertOrder([...green]);
  await control(page, "Direction").selectOption("desc");
  await assertOrder([...green].reverse());

  // Stacks shares the canvas comparator; both cases must hold there too.
  await page.getByRole("button", { name: "Stacks", exact: true }).click();
  await organize(page).click();
  await expect(page.locator(".build-type h3").filter({ hasText: "Green" })).toBeVisible();
  await control(page, "Direction").selectOption("asc");
  await assertOrder([...green]);
  await control(page, "Direction").selectOption("desc");
  await assertOrder([...green].reverse());
  await control(page, "Group by").selectOption("type");
  await control(page, "Sort by").selectOption("colors");
  await control(page, "Direction").selectOption("asc");
  await expect(page.locator(".build-type h3").filter({ hasText: "Creature" })).toBeVisible();
  await assertOrder(["Fixture Art 03", "Fixture Art 02", "Fixture Art 01", "Fixture Art 04"]);
  await control(page, "Direction").selectOption("desc");
  await assertOrder(["Fixture Art 04", "Fixture Art 01", "Fixture Art 02", "Fixture Art 03"]);
});

test("organize popover placement, dismissal and reset @mobile", async ({ page }, testInfo) => {
  const { deckId } = await seedDeck(page, `Organize popover ${testInfo.project.name} ${Date.now().toString(36)}`);
  await page.goto(`/#decks/${deckId}`);
  const trigger = organize(page);
  const panel = page.getByRole("group", { name: "Deck card organization" });
  await trigger.click();
  const triggerBox = (await trigger.boundingBox())!;
  const panelBox = (await panel.boundingBox())!;
  expect(panelBox.y).toBeGreaterThanOrEqual(triggerBox.y + triggerBox.height);
  expect(Math.abs(panelBox.x + panelBox.width - triggerBox.x - triggerBox.width)).toBeLessThanOrEqual(2);
  expect(panelBox.x).toBeGreaterThanOrEqual(0);
  expect(panelBox.x + panelBox.width).toBeLessThanOrEqual(page.viewportSize()!.width);
  await expect(panel.getByRole("button", { name: "Reset" })).toBeDisabled();
  await control(page, "Sort by").selectOption("type");
  await panel.getByRole("button", { name: "Reset" }).click();
  await expect(control(page, "Sort by")).toHaveValue("name");
  await expect(panel.getByRole("button", { name: "Reset" })).toBeDisabled();
  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await trigger.click();
  await page.locator("h2").first().click({ force: true });
  await expect(panel).toHaveCount(0);
  await trigger.click();
  await panel.getByRole("button", { name: "Close" }).click();
  await expect(panel).toHaveCount(0);
  await expect(trigger).toBeFocused();
});

test("saved deck keeps the card toolbar under the sticky bar and Organize working while stuck @mobile", async ({
  page,
}, testInfo) => {
  const width = testInfo.project.name === "chromium-mobile" ? 390 : 1280;
  await page.setViewportSize({ width, height: 900 });
  // Filler rows make the 1500px scroll reachable.
  const { deckId } = await seedDeck(page, `Sticky toolbar ${testInfo.project.name} ${Date.now().toString(36)}`, 30);
  await page.goto(`/#decks/${deckId}`);
  await expect(page.locator(".deck-content")).toBeVisible();
  const bar = page.locator(".deck-construction-controls");
  const toolbar = page.locator(".deck-list-toolbar");
  const trigger = organize(page);
  const panel = page.getByRole("group", { name: "Deck card organization" });
  await expect(bar).toBeVisible();
  await expect(toolbar).toBeVisible();
  await expect(trigger).toBeVisible();
  // The construction bar publishes its measured height; the toolbar's top follows it.
  await expect
    .poll(() =>
      page.evaluate(() => parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--deck-bar-height"))),
    )
    .toBeGreaterThan(0);

  const resting = (await toolbar.boundingBox())!;
  const barControl = bar.locator("input").first();
  const controlGap = async () => {
    const control = (await barControl.boundingBox())!;
    return (await toolbar.boundingBox())!.y - (control.y + control.height);
  };
  const restingGap = await controlGap();
  // The bar's opaque inset starts under the header's own bottom line and never covers it.
  const summary = page.locator(".deck-validation-summary");
  if (await summary.count()) {
    const summaryBox = (await summary.boundingBox())!;
    expect((await bar.boundingBox())!.y).toBeGreaterThanOrEqual(summaryBox.y + summaryBox.height - 0.5);
  }
  const barHeightBefore = await bar.evaluate((element) => (element as HTMLElement).offsetHeight);
  const registerBefore = (await page.locator(".deck-collection-toggle").boundingBox())!;
  const listLocator = page.locator(".deck-list-workspace");
  const listBefore = await listLocator.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    return { x: rect.x, width: rect.width, height: rect.height, docTop: rect.top + window.scrollY };
  });
  await page.evaluate(() => window.scrollTo({ top: 1500, behavior: "instant" }));
  expect(await page.evaluate(() => window.scrollY)).toBeGreaterThanOrEqual(1500);
  await expect(bar.locator(".deck-bar-summary")).toHaveClass(/is-visible/);
  await expect
    .poll(() => page.locator(".deck-bar-summary").evaluate((element) => getComputedStyle(element).opacity))
    .toBe("1");
  await expect
    .poll(async () => {
      const barBox = (await bar.boundingBox())!;
      const toolbarBox = (await toolbar.boundingBox())!;
      return Math.abs(toolbarBox.y - barBox.y - barBox.height);
    })
    .toBeLessThanOrEqual(1);
  const barBox = (await bar.boundingBox())!;
  const stuck = (await toolbar.boundingBox())!;
  const barBottom = barBox.y + barBox.height;
  // The compact line reserves its space; the stats button joins the row and shifts Collection left.
  expect(await bar.evaluate((element) => (element as HTMLElement).offsetHeight)).toBe(barHeightBefore);
  const registerShown = (await page.locator(".deck-collection-toggle").boundingBox())!;
  expect(registerShown.x).toBeLessThan(registerBefore.x);
  expect(registerShown.width).toBe(registerBefore.width);
  const statsBox = (await bar.locator(".deck-bar-stats-slot .deck-stats-trigger").boundingBox())!;
  expect(statsBox.x).toBeGreaterThanOrEqual(registerShown.x + registerShown.width - 1);
  expect(Math.abs(statsBox.y - registerShown.y)).toBeLessThanOrEqual(1);
  expect(statsBox.x).toBeGreaterThanOrEqual(barBox.x);
  expect(Math.abs(statsBox.x + statsBox.width - (barBox.x + barBox.width))).toBeLessThanOrEqual(1);
  expect(statsBox.x + statsBox.width).toBeLessThanOrEqual(width);
  const listShown = await listLocator.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    return { x: rect.x, width: rect.width, height: rect.height, docTop: rect.top + window.scrollY };
  });
  expect(listShown.x).toBe(listBefore.x);
  expect(listShown.width).toBe(listBefore.width);
  expect(listShown.height).toBe(listBefore.height);
  expect(Math.abs(listShown.docTop - listBefore.docTop)).toBeLessThanOrEqual(1);
  // The toolbar keeps its resting distance from the bar's controls while stuck.
  expect(Math.abs((await controlGap()) - restingGap)).toBeLessThanOrEqual(1);
  expect(Math.abs(stuck.y - barBottom)).toBeLessThanOrEqual(1);
  expect(stuck.y).toBeGreaterThanOrEqual(barBottom - 1);
  expect(stuck.y + stuck.height).toBeLessThanOrEqual(900);
  // Sticking changes only the vertical position.
  expect(Math.abs(stuck.x - resting.x)).toBeLessThanOrEqual(1);
  expect(Math.abs(stuck.width - resting.width)).toBeLessThanOrEqual(1);
  expect(await toolbar.evaluate((element) => getComputedStyle(element).position)).toBe("sticky");
  // Only the search/view outcrop paints a backdrop; the toolbar rail itself is transparent.
  expect(
    await page.locator(".deck-list-actions").evaluate((element) => getComputedStyle(element).backgroundColor),
  ).toBe("rgb(21, 21, 21)");
  // The rows' positioned controls are painted below the opaque outcrop.
  const outcropOnTop = await page.evaluate(() => {
    const element = document.querySelector(".deck-list-actions")!;
    const box = element.getBoundingClientRect();
    return [box.x + 8, box.x + box.width / 2, box.x + box.width - 8].map((x) => {
      const top = document.elementFromPoint(x, box.y + box.height / 2);
      return top ? element.contains(top) : false;
    });
  });
  expect(outcropOnTop).toEqual([true, true, true]);
  if (width > 760) {
    const preview = page.locator(".deck-list-preview-anchor");
    await expect(preview).toBeVisible();
    const previewBox = (await preview.boundingBox())!;
    // The preview now sits beside the stuck toolbar, in the same gap under the bar.
    expect(Math.abs(previewBox.y - barBottom)).toBeLessThanOrEqual(1);
    expect(previewBox.y).toBeLessThan(stuck.y + stuck.height);
  }

  const expectPanelUnderTrigger = async () => {
    const triggerBox = (await trigger.boundingBox())!;
    const panelBox = (await panel.boundingBox())!;
    expect(triggerBox.y).toBeGreaterThanOrEqual(barBottom - 1);
    expect(panelBox.y).toBeGreaterThanOrEqual(triggerBox.y + triggerBox.height - 1);
    expect(Math.abs(panelBox.x + panelBox.width - triggerBox.x - triggerBox.width)).toBeLessThanOrEqual(2);
    expect(panelBox.x).toBeGreaterThanOrEqual(0);
    expect(panelBox.x + panelBox.width).toBeLessThanOrEqual(width);
  };
  await trigger.click();
  await expectPanelUnderTrigger();
  // The popover re-places from the stuck trigger as the page scrolls.
  await page.evaluate(() => window.scrollTo({ top: 1900, behavior: "instant" }));
  expect(await page.evaluate(() => window.scrollY)).toBe(1900);
  await expectPanelUnderTrigger();
  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);
  await expect(trigger).toBeFocused();
  // Click-out and Close still work while the toolbar is stuck. Click inside the opaque
  // outcrop: the rail to its left is transparent so a card there would open its preview.
  await trigger.click();
  await expect(panel).toBeVisible();
  const outcrop = (await page.locator(".deck-list-actions").boundingBox())!;
  await page.mouse.click(outcrop.x + 4, outcrop.y + outcrop.height / 2);
  await expect(panel).toHaveCount(0);
  await trigger.click();
  await expect(panel).toBeVisible();
  await panel.getByRole("button", { name: "Close" }).click();
  await expect(panel).toHaveCount(0);
  await expect(trigger).toBeFocused();
});

test("saved decks open at the top after leaving or switching decks @mobile", async ({ page }, info) => {
  await page.setViewportSize({ width: info.project.name === "chromium-mobile" ? 390 : 1280, height: 600 });
  const first = await seedDeck(page, `Scroll first ${info.project.name} ${Date.now()}`, 93);
  const second = await seedDeck(page, `Scroll second ${info.project.name} ${Date.now()}`, 93);
  await page.goto(`/#decks/${first.deckId}`);
  await expect(page.locator(".deck-content")).toBeVisible();
  await page.evaluate(() => window.scrollTo({ top: document.documentElement.scrollHeight, behavior: "instant" }));
  expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
  await page.getByRole("button", { name: "Back to decks", exact: true }).click();
  await expect(page.locator(".deck-library")).toBeVisible();
  await page.evaluate((id) => {
    window.location.hash = `#decks/${id}`;
  }, first.deckId);
  await expect(page.locator(".deck-content")).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
  await page.evaluate(() => window.scrollTo({ top: document.documentElement.scrollHeight, behavior: "instant" }));
  expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
  await page.evaluate((id) => {
    window.location.hash = `#decks/${id}`;
  }, second.deckId);
  await expect(page.locator(".deck-content")).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
});
