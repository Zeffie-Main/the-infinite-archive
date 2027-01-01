import { randomUUID } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { closeSearchOptions, searchOptionsPanel, searchOptionsToggle } from "./build-search-helpers.js";

async function openBuild(page: Page) {
  const health = await (await page.request.get("/api/health")).json();
  const headers = { Origin: "http://127.0.0.1:4311", "x-mtg-tool-write-token": health.writeToken };
  const created = await page.request.post("/api/decks", { headers, data: { title: `Top row ${randomUUID()}` } });
  expect(created.ok(), await created.text()).toBe(true);
  const { document, catalogReview } = await created.json();
  // One card, so the Deck stats (mana curve) button shows in the header.
  const saved = await page.request.post(`/api/decks/${document.deckId}/versions`, {
    headers,
    data: {
      expectedActiveVersionId: document.version.versionId,
      expectedCatalogReview: catalogReview,
      document: {
        ...document,
        version: {
          ...document.version,
          entries: [
            {
              entryId: randomUUID(),
              board: "mainboard",
              name: "Fixture Art 01",
              quantity: 2,
              identity: { state: "known", oracleId: "40000000-0000-4000-8000-000000000001" },
              printing: {
                state: "printing",
                printingId: "30000000-0000-4000-8000-000000000001",
                finish: { state: "exact", value: "nonfoil" },
              },
            },
          ],
        },
      },
    },
  });
  expect(saved.ok(), await saved.text()).toBe(true);
  await page.goto(`/#decks/${document.deckId}`);
  await page.getByRole("button", { name: "Build mode", exact: true }).click();
  await expect(page.locator(".build-bar")).toBeVisible();
}

const bar = (page: Page) => page.getByRole("toolbar", { name: "Build controls" });

test("build top row is grouped with one Collection button last, in Tab order", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await openBuild(page);
  const names = await bar(page).evaluate((element) =>
    [...element.querySelectorAll("button, select, summary, input[type=search]")]
      .filter((control) => (control as HTMLElement).offsetParent !== null)
      .map(
        (control) =>
          control.getAttribute("aria-label") ??
          control.closest("label")?.textContent?.trim().split("\n")[0] ??
          control.textContent?.trim() ??
          "",
      ),
  );
  // Reading order: back, search, options | view, sort | select, fill | collection, tutorial, help.
  const order = [
    "Back to decks",
    "Search cards to add",
    "Search options",
    "View",
    "Sort by",
    "Select",
    "Fill deck",
    "Collection",
    "Tutorial",
    "Keyboard shortcuts",
  ];
  const at = order.map((name) => names.findIndex((value) => value.startsWith(name)));
  expect(
    at.every((index) => index >= 0),
    names.join(" | "),
  ).toBe(true);
  expect([...at].sort((a, b) => a - b)).toEqual(at);
  expect(names.at(-1)).toBe("Keyboard shortcuts");
  await expect(page.getByRole("button", { name: "Collection", exact: true })).toHaveCount(1);

  // The back arrow and the card search stay on one row, with the sliders toggle inside the field's right end (#1417, #1452).
  const [backBox, searchBox] = await Promise.all([
    page.locator(".back-to-directory").boundingBox(),
    page.locator(".deck-construction-search-field .deck-construction-search-input").boundingBox(),
  ]);
  expect(backBox && searchBox, "back and search present").toBeTruthy();
  expect(Math.abs(backBox!.y + backBox!.height / 2 - (searchBox!.y + searchBox!.height / 2))).toBeLessThanOrEqual(4);
  expect(searchBox!.x).toBeGreaterThanOrEqual(backBox!.x + backBox!.width);

  // No wrap at 1280: every group shares one row.
  const tops = await bar(page)
    .locator(".build-bar-group, .deck-collection-toggle")
    .evaluateAll((items) => items.map((item) => Math.round(item.getBoundingClientRect().bottom)));
  expect(Math.max(...tops) - Math.min(...tops)).toBeLessThanOrEqual(12);

  // Destination, Quantity and the ranking fields live in the options panel; Shortcuts is a "?" button with the same label.
  await expect(bar(page).getByLabel("Destination")).toBeHidden();
  await searchOptionsToggle(page).click();
  // The Quantity box wears the View select's bare chevrons instead of the native spinner (#1417).
  const quantity = bar(page).getByRole("spinbutton", { name: "Quantity" });
  for (const control of [bar(page).getByLabel("Destination"), quantity, bar(page).locator(".build-search-ranking")])
    await expect(control).toBeVisible();
  const steps = bar(page).getByRole("button", { name: /^(Increase|Decrease) quantity$/ });
  await expect(steps).toHaveCount(2);
  await expect(quantity).toHaveCSS("appearance", "textfield");
  const quantityBox = (await quantity.boundingBox())!;
  for (const step of await steps.all()) {
    await expect(step).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await expect(step).toHaveCSS("border-top-width", "0px");
    const stepBox = (await step.boundingBox())!;
    expect(stepBox.x).toBeGreaterThanOrEqual(quantityBox.x);
    expect(stepBox.x + stepBox.width).toBeLessThanOrEqual(quantityBox.x + quantityBox.width + 0.5);
  }
  await steps.first().click();
  await expect(quantity).toHaveValue("2");
  await steps.last().click();
  await expect(quantity).toHaveValue("1");
  const help = page.getByRole("button", { name: "Keyboard shortcuts", exact: true });
  await expect(help).toHaveText("?");
  // The bare "?" is last in the Build bar, right of Tutorial, which sits right of Collection; all stay at their old 34 px size.
  const collection = page.getByRole("button", { name: "Collection", exact: true });
  const tutorial = page.getByRole("button", { name: "Tutorial", exact: true });
  const box = (name: string) => page.getByRole("button", { name, exact: true }).boundingBox();
  const [collectionBox, tutorialBox, keys, font] = await Promise.all([
    collection.boundingBox(),
    tutorial.boundingBox(),
    help.boundingBox(),
    help.evaluate((element) => {
      const style = getComputedStyle(element);
      return { weight: style.fontWeight, size: style.fontSize };
    }),
  ]);
  expect(collectionBox && tutorialBox && keys, "bar buttons present").toBeTruthy();
  expect(collectionBox!.x + collectionBox!.width).toBeLessThanOrEqual(tutorialBox!.x + 1);
  expect(tutorialBox!.x - (collectionBox!.x + collectionBox!.width)).toBeLessThanOrEqual(12);
  expect(tutorialBox!.x + tutorialBox!.width).toBeLessThanOrEqual(keys!.x + 1);
  expect(keys!.x - (tutorialBox!.x + tutorialBox!.width)).toBeLessThanOrEqual(12);
  expect(Math.abs(keys!.width - 34)).toBeLessThanOrEqual(1);
  expect(Math.abs(keys!.height - 34)).toBeLessThanOrEqual(1);
  expect(font).toEqual({ weight: "600", size: "19.2px" });
  // The header is Build mode, Playtest, mana curve and three dots, with no shortcuts button or spacer.
  await expect(page.locator(".decks-actions").getByRole("button", { name: "Keyboard shortcuts" })).toHaveCount(0);
  await expect(page.locator(".decks-actions .deck-keys-trigger")).toHaveCount(0);
  const [toggleBox, playtestBox, curveBox, dotsBox] = await Promise.all([
    box("Build mode"),
    box("Playtest"),
    box("Deck stats"),
    box("Deck actions"),
  ]);
  expect(toggleBox && playtestBox && curveBox && dotsBox, "header buttons present").toBeTruthy();
  const gap = (left: typeof toggleBox, right: typeof toggleBox) => right!.x - (left!.x + left!.width);
  expect(Math.abs(gap(toggleBox, playtestBox) - gap(playtestBox, curveBox))).toBeLessThanOrEqual(1);
  expect(Math.abs(gap(playtestBox, curveBox) - gap(curveBox, dotsBox))).toBeLessThanOrEqual(1);
  await help.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("dialog", { name: "Keyboard shortcuts" })).toBeVisible();
});

test("the sliders toggle sits inside the search field clear of the toggle and typed text", async ({ page }) => {
  await openBuild(page);
  const search = page.locator(".deck-construction-search-input");
  const measure = () =>
    page.evaluate(() => {
      const input = document.querySelector<HTMLInputElement>(".deck-construction-search-input");
      const field = input?.closest(".deck-construction-search-field");
      const actions = field?.querySelector(".deck-construction-search-actions");
      const toggle = field?.querySelector(".deck-construction-collection-toggle");
      const gear = document.querySelector(".build-search-options-toggle");
      const summary = gear ? getComputedStyle(gear) : undefined;
      const box = (element: Element | null | undefined) => {
        const rect = element?.getBoundingClientRect();
        return rect ? { x: rect.x, right: rect.right, width: rect.width, height: rect.height } : undefined;
      };
      return {
        input: box(input),
        gear: box(gear),
        toggle: box(toggle),
        actions: box(actions),
        paddingRight: input ? Number.parseFloat(getComputedStyle(input).paddingRight) : 0,
        // Computed CSS width ignores the viewport-scale zoom that shrinks the measured box below 1280.
        gearCssWidth: summary ? Number.parseFloat(summary.width) : 0,
        gearBackground: summary?.backgroundColor,
        gearBorder: summary?.borderTopWidth,
      };
    });

  for (const width of [1280, 768]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(search).toBeVisible();
    const geometry = await measure();
    expect(geometry.input && geometry.gear && geometry.toggle, "field controls present").toBeTruthy();
    // The sliders toggle is inside the input's own box and clear of the Collection only toggle.
    expect(geometry.gear!.x).toBeGreaterThanOrEqual(geometry.input!.x);
    expect(geometry.gear!.right).toBeLessThanOrEqual(geometry.input!.right + 1);
    expect(geometry.toggle!.right).toBeLessThanOrEqual(geometry.gear!.x + 1);
    expect(Math.abs(geometry.gearCssWidth - 20)).toBeLessThanOrEqual(1);
    // A plain glyph: no button background or border.
    expect(geometry.gearBackground).toBe("rgba(0, 0, 0, 0)");
    expect(geometry.gearBorder).toBe("0px");

    // Keyboard focus moves from Collection only to the sliders toggle, which keeps its focus ring.
    await page.getByRole("button", { name: "Search only cards in my collection" }).focus();
    await page.keyboard.press("Tab");
    const focus = await page.evaluate(() => {
      const gear = document.querySelector(".build-search-options-toggle");
      return {
        active: document.activeElement === gear,
        outlineWidth: gear ? getComputedStyle(gear).outlineWidth : "",
      };
    });
    expect(focus.active).toBe(true);
    // Zoom (viewport scale) can fractionalise the 2px ring below 1280, so only require a visible ring.
    expect(Number.parseFloat(focus.outlineWidth)).toBeGreaterThanOrEqual(1.5);

    await search.fill("x".repeat(80));
    const withText = await measure();
    // The input reserves the whole action strip (clear X, toggle, glyph), so typed text ends before it.
    expect(withText.input!.right - withText.paddingRight).toBeLessThanOrEqual(withText.actions!.x + 1);
    expect(withText.paddingRight).toBeGreaterThanOrEqual(withText.actions!.width + 22);
  }
});

test("a wrapped Build bar keeps the ? beside Collection on the same row", async ({ page }) => {
  await page.setViewportSize({ width: 680, height: 800 });
  await openBuild(page);
  const collection = await page.getByRole("button", { name: "Collection", exact: true }).boundingBox();
  const help = await page.getByRole("button", { name: "Keyboard shortcuts", exact: true }).boundingBox();
  expect(collection && help, "bar buttons present").toBeTruthy();
  // The bar wrapped into more than one row, and the two controls still share the last one.
  const tops = await bar(page)
    .locator(":scope > .build-bar-group")
    .evaluateAll((items) => items.map((item) => Math.round(item.getBoundingClientRect().top)));
  expect(Math.max(...tops) - Math.min(...tops)).toBeGreaterThan(12);
  expect(Math.abs(collection!.y + collection!.height - (help!.y + help!.height))).toBeLessThanOrEqual(1);
  expect(help!.x).toBeGreaterThanOrEqual(collection!.x + collection!.width);
});

test("build top row wraps by group and never scrolls the page @mobile", async ({ page }, testInfo) => {
  if (testInfo.project.name !== "chromium-mobile") await page.setViewportSize({ width: 1000, height: 800 });
  await openBuild(page);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await searchOptionsToggle(page).click();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await expect(page.getByRole("button", { name: "Collection", exact: true })).toBeInViewport();
});

test("search options stay open beside condensed results, stack on a phone, and stay axe clean @mobile", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await openBuild(page);
  const toggle = searchOptionsToggle(page);
  const panel = searchOptionsPanel(page);
  const search = page.getByPlaceholder("Add cards", { exact: true });
  const results = page.getByRole("group", { name: "Card search results" });
  const quantity = page.getByRole("spinbutton", { name: "Quantity" });

  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(panel).toBeHidden();
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(panel).toBeVisible();

  const panelSize = () =>
    panel.evaluate((element) => {
      const style = getComputedStyle(element);
      return { width: style.width, height: style.height };
    });
  const openSize = await panelSize();

  // The panel stays open while a query is typed and while results show.
  await quantity.fill("10");
  await search.fill("Fixture Art");
  await expect(results).toBeVisible();
  await expect(quantity).toHaveValue("10");
  await expect(panel).toBeVisible();
  expect(await panelSize()).toEqual(openSize);

  const geometry = async () => {
    const boxes = await results.evaluate(
      (resultEl, panelEl) => {
        const box = (element: Element) => {
          const { x, y, width, height } = element.getBoundingClientRect();
          return { x, y, width, height };
        };
        return panelEl ? { resultBox: box(resultEl), panelBox: box(panelEl) } : null;
      },
      await panel.elementHandle(),
    );
    expect(boxes, "results and panel present").toBeTruthy();
    return boxes!;
  };
  const sideBySide = async () => {
    const { resultBox, panelBox } = await geometry();
    expect(resultBox.x + resultBox.width, "results stay left of the panel").toBeLessThan(panelBox.x);
    expect(Math.abs(resultBox.y - panelBox.y)).toBeLessThanOrEqual(1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  };

  await sideBySide();
  expect((await geometry()).resultBox.width, "results stay readable beside the panel").toBeGreaterThan(200);
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
  for (const width of [768, 761]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(page.locator("#root")).toHaveCSS("zoom", width === 768 ? "0.6" : "1");
    await expect(results).toBeVisible();
    await sideBySide();
  }

  // Below 761 px the results and the panel stack instead of overlapping.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator("#root")).toHaveCSS("zoom", "1");
  await expect(results).toBeVisible();
  const stacked = await geometry();
  expect(stacked.resultBox.y + stacked.resultBox.height).toBeLessThanOrEqual(stacked.panelBox.y + 1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);

  // Escape closes the panel and returns focus to its toggle.
  await quantity.focus();
  await page.keyboard.press("Escape");
  await expect(panel).toBeHidden();
  await expect(toggle).toBeFocused();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");

  // With the panel closed the results use the whole field again.
  await search.fill("Fixture Art");
  await expect(results).toBeVisible();
  const [fieldBox, fullResults] = await Promise.all([
    page.locator(".deck-construction-search-field").boundingBox(),
    results.boundingBox(),
  ]);
  expect(fieldBox && fullResults, "field and results present").toBeTruthy();
  expect(Math.abs(fullResults!.x - fieldBox!.x)).toBeLessThanOrEqual(1);
  expect(Math.abs(fullResults!.width - fieldBox!.width)).toBeLessThanOrEqual(1);

  // The same toggle closes it again.
  await toggle.click();
  await expect(panel).toBeVisible();
  await closeSearchOptions(page);
});

test("add-card input and back arrow measure the same in Build and plain view", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await openBuild(page);
  const measure = async () =>
    page.evaluate(() => {
      const size = (element: Element | null) => {
        const { width, height } = element?.getBoundingClientRect() ?? { width: 0, height: 0 };
        return [Math.round(width), Math.round(height)];
      };
      return {
        back: size(document.querySelector(".back-to-directory")),
        input: size(document.querySelector(".deck-construction-search-field .deck-construction-search-input")),
      };
    });
  const build = await measure();
  await page.getByRole("button", { name: "Build mode", exact: true }).click();
  await expect(page.locator(".build-bar")).toBeHidden();
  const plain = await measure();
  expect(build.back).toEqual(plain.back);
  expect(build.input[1]).toBe(plain.input[1]);
});
