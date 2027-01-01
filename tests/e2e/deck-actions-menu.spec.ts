import AxeBuilder from "@axe-core/playwright";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { seedDeck as seedDeckWithCards } from "./build-seed.js";

async function seedDeck(page: Page, title: string) {
  const health = await (await page.request.get("/api/health")).json();
  const created = await page.request.post("/api/decks", {
    headers: { Origin: "http://127.0.0.1:4311", "x-mtg-tool-write-token": health.writeToken },
    data: { title },
  });
  expect(created.ok(), await created.text()).toBe(true);
  const { document } = await created.json();
  return document.deckId as string;
}

test("Deck actions menu exposes menu semantics and keyboard focus", async ({ page }, testInfo) => {
  const deckId = await seedDeck(page, `Deck actions ${testInfo.project.name}`);
  await page.goto(`/#decks/${deckId}`);
  await expect(page.locator(".deck-content")).toBeVisible();
  const trigger = page.getByRole("button", { name: "Deck actions", exact: true });
  await expect(trigger).toHaveAttribute("aria-haspopup", "menu");
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
  const menuId = await trigger.getAttribute("aria-controls");
  expect(menuId).toBeTruthy();

  await trigger.focus();
  await page.keyboard.press("Enter");
  await expect(trigger).toHaveAttribute("aria-expanded", "true");
  const menu = page.getByRole("menu", { name: "Deck actions" });
  await expect(menu).toHaveAttribute("id", menuId!);
  const items = menu.getByRole("menuitem");
  await expect(items).toHaveCount(5);
  await expect(items.nth(0)).toHaveText("Edit");
  await expect(items.nth(1)).toHaveText("Import");
  await expect(items.nth(2)).toHaveText("Duplicate");
  await expect(items.nth(3)).toHaveText("Export");
  await expect(items.nth(4)).toHaveText("Delete");
  await expect(items.nth(0)).toBeFocused();

  await page.keyboard.press("ArrowDown");
  await expect(items.nth(1)).toBeFocused();
  await page.keyboard.press("End");
  await expect(items.nth(4)).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(items.nth(0)).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(items.nth(4)).toBeFocused();
  await page.keyboard.press("Home");
  await expect(items.nth(0)).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
  await expect(trigger).toBeFocused();

  await trigger.focus();
  await page.keyboard.press("ArrowUp");
  await expect(items.nth(4)).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
});

test("Plan decks together compares the chosen decks and Escape returns focus", async ({ page }, testInfo) => {
  const prefix = `Plan decks ${testInfo.project.name} ${Date.now().toString(36)}`;
  const titles = [`${prefix} Alpha`, `${prefix} Bravo`, `${prefix} Charlie`];
  const deckIds: string[] = [];
  for (const title of titles) deckIds.push((await seedDeckWithCards(page, title)).deckId);
  await page.goto("/#decks");
  await expect(page.locator(".deck-library")).toBeVisible();
  const trigger = page.getByRole("button", { name: "Deck actions", exact: true });
  await trigger.click();
  const menu = page.getByRole("menu", { name: "Deck actions" });
  await menu.getByRole("menuitem", { name: "Plan decks together", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Plan decks together" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("heading", { name: "Decks to plan" })).toBeVisible();
  for (const title of titles) await expect(dialog.getByRole("checkbox", { name: title, exact: true })).toBeChecked();
  // Earlier specs leave more than the 100 decks a plan accepts, so only this test's decks stay ticked.
  await dialog.getByRole("checkbox", { checked: true }).evaluateAll((boxes, kept) => {
    for (const box of boxes)
      if (!kept.includes(box.closest("label")!.textContent!.trim())) (box as HTMLElement).click();
  }, titles);
  await expect(dialog.getByRole("checkbox", { checked: true })).toHaveCount(titles.length);
  const row = dialog.locator(".plan-decks-row").filter({ hasText: "Fixture Art 01" }).first();
  const needBefore = await row.locator(".plan-decks-have").textContent();
  await dialog.getByRole("checkbox", { name: titles[2]!, exact: true }).uncheck();
  await expect(row.locator(".plan-decks-have")).not.toHaveText(needBefore!);
  const moveResponse = page.waitForResponse(
    (response) =>
      response.url().includes("/api/decks/plan") && new URL(response.url()).searchParams.getAll("deckId").length === 2,
  );
  await dialog.getByRole("button", { name: `Move ${titles[1]} up`, exact: true }).click();
  expect(new URL((await moveResponse).url()).searchParams.getAll("deckId")).toEqual([deckIds[1]!, deckIds[0]!]);
  await expect(dialog.getByRole("button", { name: `Move ${titles[1]} up`, exact: true })).toBeDisabled();
  await expect(dialog.getByRole("button", { name: `Move ${titles[1]} down`, exact: true })).toBeFocused();
  const shareCheckbox = dialog.getByRole("checkbox", { name: "Share copies between decks", exact: true });
  const shareResponse = page.waitForResponse(
    (response) =>
      response.url().includes("/api/decks/plan") && new URL(response.url()).searchParams.get("share") === "1",
  );
  await shareCheckbox.check();
  await shareResponse;
  await expect(shareCheckbox).toBeChecked();
  await expect(dialog.getByText("Copies go to the decks from top to bottom.")).toBeHidden();
  await expect(dialog.getByRole("button", { name: `Move ${titles[1]} down`, exact: true })).toBeHidden();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(trigger).toBeFocused();
});

test("Duplicate on a tile makes a Copy of deck and keeps both on the list", async ({ page }, testInfo) => {
  const title = `Deck duplicate ${testInfo.project.name} ${Date.now().toString(36)}`;
  await seedDeck(page, title);
  await page.goto("/#decks");
  await expect(page.locator(".deck-library")).toBeVisible();
  await page.getByRole("searchbox", { name: "Search", exact: true }).fill(title);
  const tile = page.locator(".deck-tile").filter({ hasText: title });
  await expect(tile).toHaveCount(1);
  const dots = page.getByRole("button", { name: `${title} options`, exact: true });
  await dots.click();
  const menu = page.getByRole("menu", { name: `${title} actions`, exact: true });
  await expect(menu).toBeVisible();
  await menu.getByRole("menuitem", { name: "Duplicate", exact: true }).click();
  const copyTitle = `Copy of ${title}`;
  await expect(page.locator(".deck-action-notice")).toHaveText(`Made “${copyTitle}”.`);
  await expect(page.locator(".deck-tile").filter({ hasText: title })).toHaveCount(2);
  await expect(page.locator(".deck-tile").filter({ hasText: copyTitle })).toHaveCount(1);
  await expect(page.locator(".deck-library")).toBeVisible();
  expect(new URL(page.url()).hash).toBe("#decks");
  await expect(dots).toBeFocused();
});

test("Edit opens the deck editor from inside the open deck and keeps the next card change saving", async ({
  page,
}, testInfo) => {
  const title = `Open deck edit ${testInfo.project.name} ${Date.now().toString(36)}`;
  const { deckId } = await seedDeckWithCards(page, title);
  await page.goto(`/#decks/${deckId}`);
  await expect(page.locator(".deck-content")).toBeVisible();
  const increase = page.getByRole("button", { name: "Increase Fixture Art 01 quantity", exact: true });
  await expect(increase).toBeEnabled();
  await page.waitForLoadState("networkidle");
  const postVersion = () =>
    page.waitForResponse(
      (response) => response.url().includes(`/api/decks/${deckId}/versions`) && response.request().method() === "POST",
    );
  let saved = postVersion();
  await increase.click();
  expect((await saved).ok()).toBe(true);
  await expect(page.locator("[data-save-state]")).toHaveAttribute("data-save-state", "idle");

  const trigger = page.getByRole("button", { name: "Deck actions", exact: true });
  await trigger.click();
  await page.getByRole("menuitem", { name: "Edit", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Edit deck" });
  await expect(dialog).toBeVisible();
  const newTitle = `${title} edited`;
  await dialog.getByRole("textbox", { name: "Name", exact: true }).fill(newTitle);
  await dialog.getByRole("combobox", { name: "Format", exact: true }).selectOption("modern-paper");
  await dialog.getByRole("button", { name: "Save", exact: true }).click();
  await expect(dialog.getByRole("alertdialog")).toContainText("Change format from Commander to Modern?");
  const formatSaved = page.waitForResponse(
    (response) => response.url().includes(`/api/decks/${deckId}/presentation`) && response.request().method() === "PUT",
  );
  await dialog.getByRole("button", { name: "Change format", exact: true }).click();
  expect((await formatSaved).ok()).toBe(true);
  await expect(dialog).toBeHidden();
  await expect(page.getByRole("heading", { name: newTitle, exact: true })).toBeVisible();
  await expect(page.getByLabel("Deck validation summary")).toContainText("Modern");
  await expect(trigger).toBeFocused();

  await expect(increase).toBeEnabled();
  saved = postVersion();
  await increase.click();
  expect((await saved).ok()).toBe(true);
  await expect(page.locator("[data-save-state]")).toHaveAttribute("data-save-state", "idle");
  await expect(page.locator(".deck-entry-row .deck-entry-live-quantity").first()).toHaveText("4");

  await page.reload();
  await expect(page.locator(".deck-content")).toBeVisible();
  await expect(page.getByRole("heading", { name: newTitle, exact: true })).toBeVisible();
  await expect(page.getByLabel("Deck validation summary")).toContainText("Modern");
  await expect(page.locator(".deck-entry-row .deck-entry-live-quantity").first()).toHaveText("4");
});

test("Delete is separated and still opens the confirmation sheet", async ({ page }, testInfo) => {
  const deckId = await seedDeck(page, `Deck actions delete ${testInfo.project.name}`);
  await page.goto(`/#decks/${deckId}`);
  await expect(page.locator(".deck-content")).toBeVisible();
  const trigger = page.getByRole("button", { name: "Deck actions", exact: true });
  await trigger.click();
  const menu = page.getByRole("menu", { name: "Deck actions" });
  const deleteItem = menu.locator('[role="separator"] + [role="menuitem"]');
  await expect(deleteItem).toHaveText("Delete");
  await expect(deleteItem).toHaveCSS("color", "rgb(237, 131, 116)");
  await deleteItem.click();
  const sheet = page.getByRole("dialog", { name: /^Delete / });
  await expect(sheet).toBeVisible();
  await expect(sheet.getByRole("button", { name: "Delete", exact: true })).toBeVisible();
  await sheet.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(sheet).toBeHidden();
  await expect(trigger).toBeFocused();
});

test("Deck box menu opens with keyboard focus from the tile @mobile", async ({ page }, testInfo) => {
  const title = `Deck box menu ${testInfo.project.name} ${testInfo.retry}`;
  // Put the trigger below the fold even when this spec runs against an empty store.
  for (let index = 0; index < 12; index++) {
    await seedDeck(page, `A fixture deck ${testInfo.retry} ${index}`);
  }
  await seedDeck(page, title);
  await page.goto("/#decks");
  const trigger = page.getByRole("button", { name: `${title} options`, exact: true });
  await expect(trigger).toBeVisible();
  await expect(trigger).not.toBeInViewport();
  await trigger.focus();
  await page.keyboard.press("Enter");
  await expect(trigger).toHaveAttribute("aria-expanded", "true");
  await expect(trigger).toBeInViewport();
  const menu = page.getByRole("menu", { name: `${title} actions` });
  await expect(menu.getByRole("menuitem", { name: "Edit", exact: true })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
  await expect(trigger).toBeFocused();

  await page.keyboard.press("Enter");
  await page.getByRole("menuitem", { name: "Delete", exact: true }).click();
  const sheet = page.getByRole("dialog", { name: /^Delete / });
  await expect(sheet).toBeVisible();
  await expect(sheet).toContainText(title);
  await sheet.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(sheet).toBeHidden();
  await expect(trigger).toBeFocused();
  expect(new URL(page.url()).hash).toBe("#decks");
});

type MenuSnapshot = {
  labels: (string | null)[];
  classes: string[];
  separators: number;
  itemStyles: Array<Record<string, string>>;
  menuStyle: Record<string, string>;
};

async function menuSnapshot(page: Page, menu: Locator): Promise<MenuSnapshot> {
  // Park the pointer and drop focus so both triggers compare base styles, not a stray hover ring.
  await page.mouse.move(0, 0);
  const snapshot = await menu.evaluate((element) => {
    const active = document.activeElement;
    if (active instanceof HTMLElement && element.contains(active)) active.blur();
    const read = (node: Element) => {
      const style = getComputedStyle(node);
      return {
        color: style.color,
        backgroundColor: style.backgroundColor,
        borderRadius: style.borderRadius,
        padding: style.padding,
        font: style.font,
        textAlign: style.textAlign,
      };
    };
    const items = [...element.querySelectorAll('[role="menuitem"]')];
    const style = getComputedStyle(element);
    return {
      labels: items.map((item) => item.textContent),
      classes: items.map((item) => item.className),
      separators: element.querySelectorAll('[role="separator"]').length,
      itemStyles: items.map(read),
      menuStyle: {
        backgroundColor: style.backgroundColor,
        border: style.border,
        borderRadius: style.borderRadius,
        padding: style.padding,
        minWidth: style.minWidth,
      },
    };
  });
  // The menu owns Escape; put keyboard focus back on an item after the base-style read.
  await menu.getByRole("menuitem").first().focus();
  return snapshot;
}

async function hoverSnapshot(menu: Locator) {
  const read = (item: Locator) =>
    item.evaluate((element) => {
      const style = getComputedStyle(element);
      return { color: style.color, background: style.backgroundColor };
    });
  // Skip the focused first item so focus-visible cannot colour one trigger's sample but not the other.
  const second = menu.getByRole("menuitem").nth(1);
  const last = menu.getByRole("menuitem").last();
  await second.hover();
  const neutral = await read(second);
  await last.hover();
  return { neutral, danger: await read(last) };
}

/** The shared menu closes on scroll; settle Playwright's smooth auto-scroll before opening it. */
async function openDots(page: Page, dots: Locator) {
  await page.evaluate(() => {
    document.documentElement.style.scrollBehavior = "auto";
  });
  await dots.scrollIntoViewIfNeeded();
  await page.waitForTimeout(50);
  await page.evaluate(() => {
    document.documentElement.style.scrollBehavior = "";
  });
  await dots.click();
}

async function expectMenuAtDots(menu: Locator, dots: Locator) {
  const [menuBox, dotsBox] = await Promise.all([menu.boundingBox(), dots.boundingBox()]);
  expect(menuBox).not.toBeNull();
  expect(dotsBox).not.toBeNull();
  expect(
    Math.hypot(menuBox!.x - dotsBox!.x, menuBox!.y - dotsBox!.y),
    JSON.stringify({ menuBox, dotsBox }),
  ).toBeLessThan(200);
}

test("Deck box menu matches the right-click menu at the keyboard and viewport edges @mobile", async ({
  page,
}, testInfo) => {
  test.setTimeout(60_000);
  const title = `Deck menu parity ${testInfo.project.name} ${Date.now().toString(36)}`;
  await seedDeck(page, title);
  await page.goto("/#decks");
  await page.getByRole("searchbox", { name: "Search", exact: true }).fill(title);
  const tile = page.locator(".deck-tile").filter({ hasText: title });
  await expect(tile).toHaveCount(1);
  const dots = page.getByRole("button", { name: `${title} options`, exact: true });
  const menu = page.getByRole("menu", { name: `${title} actions`, exact: true });

  // The reference right-click menu (Shift+F10 on touch, where a right-click is not a gesture).
  if (testInfo.project.name === "chromium-mobile") {
    await tile.focus();
    await page.keyboard.press("Shift+F10");
  } else {
    await tile.click({ button: "right" });
  }
  await expect(menu).toBeVisible();
  const contextSnapshot = await menuSnapshot(page, menu);
  expect(contextSnapshot.labels).toEqual(["Edit", "Open with Builder", "Duplicate", "Export", "Delete"]);
  const contextHover = await hoverSnapshot(menu);
  const axe = await new AxeBuilder({ page }).include('[role="menu"]').analyze();
  expect(
    axe.violations.filter(({ impact }) => impact === "serious" || impact === "critical"),
    JSON.stringify(axe.violations.map(({ id, impact }) => ({ id, impact }))),
  ).toEqual([]);
  await page.keyboard.press("Escape");
  await expect(tile).toBeFocused();

  // The dots open that same menu with the same items, classes and computed styles.
  await openDots(page, dots);
  await expect(menu).toBeVisible();
  await expect(dots).toHaveAttribute("aria-expanded", "true");
  // The menu must open at its trigger, not at the window corner.
  await expectMenuAtDots(menu, dots);
  expect(await menuSnapshot(page, menu)).toEqual(contextSnapshot);
  expect(await hoverSnapshot(menu)).toEqual(contextHover);
  await page.keyboard.press("Escape");
  await expect(dots).toBeFocused();
  await expect(dots).toHaveAttribute("aria-expanded", "false");

  // Enter, Space and the arrows all open it; Escape returns focus to the dots.
  await dots.focus();
  await page.keyboard.press("Enter");
  await expect(menu.getByRole("menuitem").first()).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(menu.getByRole("menuitem").nth(1)).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dots).toBeFocused();

  await page.keyboard.press(" ");
  await expect(menu.getByRole("menuitem").first()).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dots).toBeFocused();

  await page.keyboard.press("ArrowDown");
  await expect(menu.getByRole("menuitem").first()).toBeFocused();
  await page.keyboard.press("Escape");
  await page.keyboard.press("ArrowUp");
  await expect(menu.getByRole("menuitem").last()).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dots).toBeFocused();

  // The anchor also holds at the desktop and compact layout widths on both projects.
  for (const width of [1280, 768]) {
    await page.setViewportSize({ width, height: 900 });
    await openDots(page, dots);
    await expect(menu).toBeVisible();
    await expectMenuAtDots(menu, dots);
    await page.keyboard.press("Escape");
    await expect(dots).toBeFocused();
  }

  // Pinned to the bottom-right corner, the menu flips above the dots and clamps into view.
  await page.evaluate(() => {
    const trigger = document.querySelector<HTMLElement>(".deck-box-menu__trigger");
    const wrapper = trigger?.parentElement;
    if (!wrapper) throw new Error("deck box menu missing");
    wrapper.style.position = "fixed";
    wrapper.style.inset = "auto -40px 4px auto";
    wrapper.style.zIndex = "1000";
  });
  // The trigger now sits off the right edge on purpose; click it without Playwright's actionability scroll.
  await dots.evaluate((element: HTMLButtonElement) => element.click());
  await expect(menu).toBeVisible();
  const [menuBox, dotsBox] = await Promise.all([menu.boundingBox(), dots.boundingBox()]);
  const viewport = page.viewportSize();
  expect(menuBox).not.toBeNull();
  expect(dotsBox).not.toBeNull();
  expect(viewport).not.toBeNull();
  expect(menuBox!.x).toBeGreaterThanOrEqual(0);
  expect(menuBox!.y).toBeGreaterThanOrEqual(0);
  expect(menuBox!.x + menuBox!.width).toBeLessThanOrEqual(viewport!.width);
  expect(menuBox!.y + menuBox!.height).toBeLessThanOrEqual(viewport!.height);
  expect(menuBox!.y + menuBox!.height).toBeLessThanOrEqual(dotsBox!.y);
  await page.keyboard.press("Escape");
  await expect(dots).toBeFocused();
});

test("Deck actions menu stays inside the viewport @mobile", async ({ page }, testInfo) => {
  const deckId = await seedDeck(page, `Deck actions width ${testInfo.project.name}`);
  for (const width of [320, 390, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    await page.goto(`/#decks/${deckId}`);
    await expect(page.locator(".deck-content")).toBeVisible();
    await page.getByRole("button", { name: "Deck actions", exact: true }).click();
    const menu = page.getByRole("menu", { name: "Deck actions" });
    await expect(menu).toBeVisible();
    const box = await menu.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(width);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.keyboard.press("Escape");
  }
});
