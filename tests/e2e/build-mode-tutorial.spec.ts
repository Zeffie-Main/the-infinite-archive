import { randomUUID } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { seedDeck } from "./build-seed.js";

const tutorialKey = "mtg-tool.build-tutorial.v1";

const buildToggle = (page: Page) => page.getByRole("button", { name: "Build mode", exact: true });
const tutorialButton = (page: Page) => page.getByRole("button", { name: "Tutorial", exact: true });
const panel = (page: Page) => page.getByRole("region", { name: "Tutorial", exact: true });
const offer = (page: Page) => page.getByRole("dialog", { name: "New to deck building?" });
const reminder = (page: Page) => page.locator(".build-tutorial-reminder");

async function startWithEmptyTutorial(page: Page) {
  // storageState marks the tutorial done for other specs; this one starts as a first visit.
  await page.goto("/#decks");
  await page.evaluate((key) => window.localStorage.removeItem(key), tutorialKey);
}

async function openBuild(page: Page, deckId: string) {
  await page.goto(`/#decks/${deckId}`);
  await buildToggle(page).click();
  await expect(page.locator(".build-bar")).toBeVisible();
}

async function axeViolations(page: Page) {
  // Fades (the tab deck name) are mid-transition when axe samples them; reduced motion turns transitions off (styles.css).
  await page.emulateMedia({ reducedMotion: "reduce" });
  for (const selector of [".build-tabs-deck-name", ".build-tabs-details", ".deck-bar-summary"]) {
    const faded = page.locator(selector);
    if (!(await faded.count())) continue;
    await expect.poll(() => faded.evaluate((element) => getComputedStyle(element).opacity)).toMatch(/^(0|1)$/);
  }
  await page.evaluate(() =>
    Promise.all(document.getAnimations().map((animation) => animation.finished.catch(() => undefined))),
  );
  return (await new AxeBuilder({ page }).analyze()).violations.filter(
    ({ impact }) => impact === "serious" || impact === "critical",
  );
}

async function expectOutline(page: Page, selector: string) {
  const outline = await page.locator(selector).evaluate((element) => {
    const style = getComputedStyle(element);
    return { style: style.outlineStyle, width: Number.parseFloat(style.outlineWidth) };
  });
  expect(outline.style, selector).toBe("solid");
  expect(outline.width, selector).toBeGreaterThan(0);
}

test("a first Build-mode visit offers the guide, Close leaves one reminder, then nothing", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await startWithEmptyTutorial(page);
  const { deckId } = await seedDeck(page, `Tutorial offer ${randomUUID()}`);
  await openBuild(page, deckId);

  const offerDialog = offer(page);
  await expect(offerDialog).toBeVisible();
  await expect(offerDialog).toContainText("New to deck building?");
  await expect(offerDialog).toContainText(
    "A short guide shows you how to build a Commander deck, one step at a time, right here in Build mode.",
  );
  await expect(offerDialog.getByRole("button", { name: "Start tutorial", exact: true })).toBeVisible();
  const close = offerDialog.getByRole("button", { name: "Close", exact: true });
  await expect(close).toBeVisible();
  expect(await axeViolations(page)).toEqual([]);
  await close.click();
  await expect(offerDialog).toBeHidden();
  expect(await page.evaluate((key) => window.localStorage.getItem(key), tutorialKey)).toBe("closed");

  // The next Build-mode visit shows the reminder line once.
  await buildToggle(page).click();
  await expect(page.locator(".build-bar")).toBeHidden();
  await buildToggle(page).click();
  await expect(page.locator(".build-bar")).toBeVisible();
  await expect(offer(page)).toBeHidden();
  await expect(reminder(page)).toHaveAttribute("role", "status");
  await expect(reminder(page)).toContainText("You can start the tutorial any time with the Tutorial button.");
  await reminder(page).getByRole("button", { name: "Got it", exact: true }).click();
  await expect(reminder(page)).toBeHidden();

  // The third visit shows neither the window nor the reminder.
  await buildToggle(page).click();
  await expect(page.locator(".build-bar")).toBeHidden();
  await buildToggle(page).click();
  await expect(page.locator(".build-bar")).toBeVisible();
  await expect(offer(page)).toBeHidden();
  await expect(reminder(page)).toBeHidden();
  await expect(panel(page)).toBeHidden();
});

test("the Tutorial button walks all seven steps, outlines each control, and stays axe-clean at 1280", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/#decks");
  await page.evaluate((key) => window.localStorage.setItem(key, "done"), tutorialKey);
  const { deckId } = await seedDeck(page, `Tutorial guide ${randomUUID()}`);
  await openBuild(page, deckId);
  await expect(offer(page)).toBeHidden();
  await expect(reminder(page)).toBeHidden();

  const trigger = tutorialButton(page);
  await expect(trigger).toBeVisible();
  await trigger.click();
  const guide = panel(page);
  await expect(guide).toBeVisible();
  await expect(guide.getByRole("heading")).toBeFocused();
  await expect(guide).toHaveText(/Step 1 of 7/);
  await expect(guide.getByRole("heading", { name: "A Commander deck in short" })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.dataset.tutorialStep)).toBe("intro");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  const panelBox = await guide.boundingBox();
  expect(panelBox).not.toBeNull();
  expect(Math.abs(panelBox!.width - 340)).toBeLessThanOrEqual(1);
  expect(Math.abs(panelBox!.x + panelBox!.width - (1280 - 16))).toBeLessThanOrEqual(1);
  expect(Math.abs(panelBox!.y + panelBox!.height - (800 - 16))).toBeLessThanOrEqual(1);
  expect(await axeViolations(page)).toEqual([]);

  const steps = [
    { id: "intro", title: "A Commander deck in short", outline: [] as string[] },
    { id: "commander", title: "Pick your commander", outline: [".deck-choose-commander"] },
    { id: "search", title: "Add cards you like", outline: [".deck-construction-search-field"] },
    { id: "save", title: "Save your deck", outline: [".build-save"] },
    { id: "fill", title: "Let the app fill the rest", outline: [".build-fill-trigger"] },
    { id: "check", title: "Check the rules", outline: [".deck-validation-summary"] },
    {
      id: "play",
      title: "See how it plays",
      outline: ['.build-tab[data-tab="stats"]', ".deck-playtest-trigger"],
    },
  ];
  for (const [index, step] of steps.entries()) {
    if (index > 0) {
      await guide.getByRole("button", { name: "Next", exact: true }).click();
      await expect(guide.getByRole("heading")).toBeFocused();
    }
    await expect(guide).toHaveText(new RegExp(`Step ${index + 1} of 7`));
    await expect(guide.getByRole("heading", { name: step.title, exact: true })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.dataset.tutorialStep)).toBe(step.id);
    for (const selector of step.outline) await expectOutline(page, selector);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  }
  await expect(guide.getByRole("button", { name: "Next", exact: true })).toBeHidden();
  await guide.getByRole("button", { name: "Finish", exact: true }).click();
  await expect(guide).toBeHidden();
  await expect(trigger).toBeFocused();
  expect(await page.evaluate(() => document.documentElement.dataset.tutorialStep)).toBeUndefined();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});
