import { randomUUID } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { clickBuildSave, openEditableList } from "./deck-actions-helpers.js";

const origin = "http://127.0.0.1:4311";
const artOracleId = "40000000-0000-4000-8000-000000000001";
const artPrintingId = "30000000-0000-4000-8000-000000000001";

type SeedEntry = {
  name: string;
  quantity: number;
  oracleId?: string;
  printingId?: string;
  unresolved?: boolean;
};

async function seedDeck(page: Page, title: string, entries: SeedEntry[]) {
  const health = await (await page.request.get("/api/health")).json();
  const headers = { Origin: origin, "x-mtg-tool-write-token": health.writeToken };
  const directory = await (await page.request.get("/api/decks")).json();
  const created = await page.request.post("/api/decks", {
    headers,
    data: { title, ...(directory.catalogReview ? { expectedCatalogReview: directory.catalogReview } : {}) },
  });
  expect(created.ok(), await created.text()).toBe(true);
  const saved = await created.json();
  if (entries.length === 0) return saved.document.deckId as string;
  const document = {
    ...saved.document,
    version: {
      ...saved.document.version,
      entries: entries.map((entry) => ({
        entryId: randomUUID(),
        name: entry.name,
        board: "mainboard",
        quantity: entry.quantity,
        identity: entry.unresolved
          ? { state: "unknown", unresolvedId: randomUUID(), reason: "unresolved" }
          : { state: "known", oracleId: entry.oracleId },
        printing: entry.unresolved
          ? { state: "unlocked" }
          : { state: "printing", printingId: entry.printingId, finish: { state: "exact", value: "nonfoil" } },
      })),
    },
  };
  const revised = await page.request.post(`/api/decks/${saved.document.deckId}/versions`, {
    headers,
    data: {
      document,
      expectedActiveVersionId: saved.document.version.versionId,
      expectedCatalogReview: saved.catalogReview,
    },
  });
  expect(revised.ok(), await revised.text()).toBe(true);
  return saved.document.deckId as string;
}

function overlaps(
  a: { x: number; y: number; width: number; height: number },
  b: { x: number; y: number; width: number; height: number },
) {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}

async function panelBox(panel: Locator) {
  const box = await panel.boundingBox();
  expect(box).not.toBeNull();
  return box!;
}

/** The painted extent of each element's text, which can overflow its grid cell. */
async function textRects(locator: Locator) {
  return locator.evaluateAll((elements) =>
    elements.map((element) => {
      const range = document.createRange();
      range.selectNodeContents(element);
      const rect = range.getBoundingClientRect();
      return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom };
    }),
  );
}

function expectNoOverlap(rects: { left: number; right: number; top: number; bottom: number }[], label: string) {
  for (let first = 0; first < rects.length; first += 1) {
    for (let second = first + 1; second < rects.length; second += 1) {
      const a = rects[first]!;
      const b = rects[second]!;
      const overlap =
        a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5;
      expect(overlap, `${label}: text ${first} and ${second} overlap`).toBe(false);
    }
  }
}

test("Deck stats opens by hover, focus, click and keyboard, then closes and stays in the viewport @mobile", async ({
  page,
}, testInfo) => {
  const title = `Deck stats ${testInfo.project.name} ${Date.now().toString(36)}`;
  const deckId = await seedDeck(page, title, [
    { name: "Fixture Art 01", quantity: 2, oracleId: artOracleId, printingId: artPrintingId },
    { name: "Unknown fixture card", quantity: 1, unresolved: true },
  ]);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`/#decks/${deckId}`);
  await expect(page.locator(".deck-content")).toBeVisible();

  const trigger = page.getByRole("button", { name: "Deck stats", exact: true });
  const panel = page.locator(".deck-stats-popover");
  // Known pre-existing empty-art placeholder outside #136; every other rule on
  // the open deck page still runs.
  const scan = () => new AxeBuilder({ page }).analyze();
  await expect(trigger).toBeVisible();
  await expect(panel).toHaveCount(0);
  await expect(page.locator(".deck-stats")).toHaveCount(0);

  const contentBefore = await page.locator(".deck-content").boundingBox();
  await trigger.hover();
  await expect(panel).toBeVisible();
  await expect(trigger).toHaveAttribute("aria-expanded", "true");
  const panelId = await trigger.getAttribute("aria-controls");
  expect(panelId).toBeTruthy();
  await expect(panel).toHaveAttribute("id", panelId!);
  await expect(panel).toHaveAttribute("aria-label", "Deck stats");
  await expect(panel.getByTitle("0 nonland cards at mana value 1")).toBeVisible();
  await expect(panel.getByTitle("2 green cards")).toBeVisible();
  await expect(panel.getByTitle("2 Creature cards")).toBeVisible();
  // The authored Fixture Art rows have no mana value, so its two copies are
  // unknown for the curve too; one unresolved copy makes the total 3.
  await expect(panel.getByText(/missing catalog facts|unknown/i)).toHaveCount(0);
  const contentAfter = await page.locator(".deck-content").boundingBox();
  expect(contentAfter?.y).toBe(contentBefore?.y);

  // Hover preview survives the real trigger-to-panel traversal across the gap,
  // then closes after the grace period; moving away does not pin it.
  const triggerBox = await panelBox(trigger);
  const hoverPanelBox = await panelBox(panel);
  await page.mouse.move(triggerBox.x + triggerBox.width / 2, triggerBox.y + triggerBox.height / 2);
  await page.mouse.move(hoverPanelBox.x + hoverPanelBox.width / 2, hoverPanelBox.y + 24, { steps: 12 });
  await page.waitForTimeout(250);
  await expect(panel).toBeVisible();
  await page.mouse.move(4, 4);
  await expect(panel).toBeHidden({ timeout: 2000 });
  await expect(trigger).toHaveAttribute("aria-expanded", "false");

  // Keyboard focus previews, Escape closes and returns focus to the trigger. The
  // empty commander prompt lives in the card list, after the header's paired
  // stats and menu buttons.
  await page.getByRole("button", { name: "Edit deck name", exact: true }).focus();
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: "Build mode", exact: true })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: "Playtest", exact: true })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(trigger).toBeFocused();
  await expect(panel).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(panel).toBeHidden();
  await expect(trigger).toBeFocused();

  // A hover preview still closes on pointer leave when the trigger keeps focus.
  await trigger.hover();
  await expect(panel).toBeVisible();
  await page.mouse.move(4, 4);
  await expect(panel).toBeHidden({ timeout: 2000 });
  await expect(trigger).toBeFocused();

  // Escape dismisses a hover preview without moving focus from another control.
  await trigger.hover();
  await expect(panel).toBeVisible();
  const pencil = page.getByRole("button", { name: "Edit deck name", exact: true });
  await pencil.focus();
  await expect(panel).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(panel).toBeHidden();
  await expect(pencil).toBeFocused();
  await trigger.focus();

  // A focus preview is not converted to a hover preview by pointer movement.
  await page.keyboard.press("Tab");
  await page.keyboard.press("Shift+Tab");
  await expect(trigger).toBeFocused();
  await expect(panel).toBeVisible();
  await panel.hover();
  await page.mouse.move(4, 4);
  await page.waitForTimeout(250);
  await expect(panel).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(panel).toBeHidden();

  // Clicking inside is not an outside click; the focusable panel takes focus
  // and Tab then leaves without trapping.
  await page.keyboard.press("Tab");
  await page.keyboard.press("Shift+Tab");
  await expect(trigger).toBeFocused();
  await expect(panel).toBeVisible();
  await panel.click();
  await expect(panel).toBeFocused();
  await page.waitForTimeout(250);
  await expect(panel).toBeVisible();
  await page.keyboard.press("Tab");
  await expect(panel).toBeHidden({ timeout: 2000 });
  await expect(trigger).not.toBeFocused();

  // Enter and Space activate the real button: pin the stats inline above the
  // card search, with no popover; Escape or a second press unpins.
  const pinned = page.locator(".deck-stats-pinned");
  await trigger.focus();
  await page.keyboard.press("Escape");
  await page.keyboard.press("Enter");
  await expect(trigger).toHaveAttribute("aria-expanded", "true");
  await expect(trigger).toHaveAttribute("aria-controls", "deck-stats-pinned");
  await expect(pinned).toBeVisible();
  await expect(panel).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(pinned).toHaveCount(0);
  await page.keyboard.press("Space");
  await expect(pinned).toBeVisible();
  await page.keyboard.press("Space");
  await expect(pinned).toHaveCount(0);
  await expect(trigger).toHaveAttribute("aria-expanded", "false");

  await trigger.click();
  await expect(trigger).toHaveAttribute("aria-expanded", "true");
  await expect(pinned).toBeVisible();
  // Zero-count colours and types stay out of the pinned box, and the hidden
  // summary lists exactly the rows a sighted reader sees.
  await expect(pinned.locator(".deck-stats-legend-name")).toHaveText(["Green", "Creature"]);
  await expect(pinned.locator(".deck-visually-hidden li")).toHaveText(["Green: 2", "Creature: 2"]);
  // The pinned stats sit directly above the card search as a centred card of at
  // most 44rem, and hovering adds no popover.
  const pinnedBox = await panelBox(pinned);
  const searchBox = await panelBox(page.locator(".deck-construction-controls"));
  // The bar's opaque inset must not cover the open box's bottom edge (#1401).
  expect(pinnedBox.y + pinnedBox.height).toBeLessThanOrEqual(searchBox.y);
  expect(searchBox.y - (pinnedBox.y + pinnedBox.height)).toBeLessThan(40);
  expect(Math.abs(pinnedBox.x + pinnedBox.width / 2 - (searchBox.x + searchBox.width / 2))).toBeLessThanOrEqual(2);
  const cap = await page.evaluate(() => 44 * Number.parseFloat(getComputedStyle(document.documentElement).fontSize));
  expect(pinnedBox.width).toBeLessThanOrEqual(cap + 1);
  // The three stat groups share that card's width instead of crowding its left side (#506).
  const statsBox = await panelBox(pinned.locator(".deck-stats"));
  const groupBoxes = await pinned
    .locator(".deck-stats > div:not(.deck-stats-notes)")
    .evaluateAll((groups) => groups.map((group) => group.getBoundingClientRect().toJSON() as DOMRect));
  expect(groupBoxes).toHaveLength(3);
  expect(new Set(groupBoxes.map((group) => Math.round(group.top))).size).toBe(1);
  expect(Math.abs(groupBoxes[2]!.right - (statsBox.x + statsBox.width))).toBeLessThanOrEqual(2);
  await page.mouse.move(4, 4);
  await trigger.hover();
  await page.waitForTimeout(250);
  await expect(panel).toHaveCount(0);
  expect((await scan()).violations).toEqual([]);
  await trigger.click();
  await expect(pinned).toHaveCount(0);

  await page.mouse.move(4, 4);
  await trigger.hover();
  await expect(panel).toBeVisible();
  expect((await scan()).violations).toEqual([]);

  // A live viewport resize repositions the fixed panel inside the new bounds.
  // Start from a focus preview: the resize moves the trigger out from under the
  // pointer, which closes a hover preview.
  await trigger.evaluate((element) => (element as HTMLElement).blur());
  await page.mouse.move(4, 4);
  await expect(panel).toBeHidden();
  await trigger.focus();
  await expect(panel).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect
    .poll(async () => {
      const box = await panel.boundingBox();
      return Boolean(box && box.x >= 0 && box.x + box.width <= 390 && box.y >= 0 && box.y + box.height <= 844);
    })
    .toBe(true);
  await page.keyboard.press("Escape");
  await expect(panel).toBeHidden();

  for (const [width, height] of [
    [1280, 800],
    [390, 844],
    [320, 320],
  ] as const) {
    await page.setViewportSize({ width, height });
    await page.goto(`/#decks/${deckId}`);
    await expect(page.locator(".deck-content")).toBeVisible();
    const opened = page.getByRole("button", { name: "Deck stats", exact: true });
    await opened.evaluate((element) => (element as HTMLElement).blur());
    await opened.focus();
    const openPanel = page.locator(".deck-stats-popover");
    await expect(openPanel).toBeVisible();
    await expect
      .poll(async () => {
        const box = await openPanel.boundingBox();
        return Boolean(box && box.x >= 0 && box.x + box.width <= width && box.y >= 0 && box.y + box.height <= height);
      })
      .toBe(true);
    const box = await panelBox(openPanel);
    const triggerBox = await panelBox(opened);
    const headingBox = await panelBox(page.locator(".decks-heading"));
    const actionsBox = await panelBox(page.getByRole("button", { name: "Deck actions", exact: true }));
    expect(overlaps(box, triggerBox)).toBe(false);
    expect(overlaps(box, headingBox)).toBe(false);
    expect(overlaps(box, actionsBox)).toBe(false);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    expect(await openPanel.evaluate((element) => getComputedStyle(element).overflowY)).toBe("auto");
    if (height === 320) {
      expect(await openPanel.evaluate((element) => element.scrollHeight > element.clientHeight)).toBe(true);
      await page.keyboard.press("Tab");
      await expect(openPanel).toBeFocused();
      expect((await scan()).violations).toEqual([]);
      await page.keyboard.press("PageDown");
      await expect.poll(() => openPanel.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
    }
    await page.keyboard.press("Escape");
    await expect(openPanel).toBeHidden();
    await expect(opened).toBeFocused();
  }

  // Growing from the clamped phone viewport re-measures into the room.
  await page.setViewportSize({ width: 320, height: 480 });
  await page.goto(`/#decks/${deckId}`);
  await expect(page.locator(".deck-content")).toBeVisible();
  const focusTarget = page.getByRole("button", { name: "Deck stats", exact: true });
  await focusTarget.evaluate((element) => (element as HTMLElement).blur());
  await focusTarget.focus();
  const clampedPanel = page.locator(".deck-stats-popover");
  await expect(clampedPanel).toBeVisible();
  await page.setViewportSize({ width: 1280, height: 800 });
  await expect
    .poll(async () => {
      const box = await clampedPanel.boundingBox();
      return Boolean(box && box.width > 500);
    })
    .toBe(true);
  await expect.poll(() => clampedPanel.evaluate((element) => element.scrollHeight <= element.clientHeight)).toBe(true);
  await page.keyboard.press("Escape");

  // Touch projects must be able to pin and unpin with taps alone.
  if (testInfo.project.name === "chromium-mobile") {
    const touchTrigger = page.getByRole("button", { name: "Deck stats", exact: true });
    await touchTrigger.tap();
    await expect(page.locator(".deck-stats-pinned")).toBeVisible();
    await touchTrigger.tap();
    await expect(page.locator(".deck-stats-pinned")).toHaveCount(0);
  }

  // Scrolling the trigger out of view closes the panel instead of leaving it
  // anchored off-screen.
  await page.setViewportSize({ width: 1280, height: 400 });
  await page.goto(`/#decks/${deckId}`);
  await expect(page.locator(".deck-content")).toBeVisible();
  const scrollTarget = page.getByRole("button", { name: "Deck stats", exact: true });
  await scrollTarget.evaluate((element) => (element as HTMLElement).blur());
  await scrollTarget.focus();
  const scrollPanel = page.locator(".deck-stats-popover");
  await expect(scrollPanel).toBeVisible();
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await expect(scrollPanel).toBeHidden({ timeout: 3000 });
});

test("Deck stats fits its 180 px budget with both top boxes open and a phone width @mobile", async ({
  page,
}, testInfo) => {
  const deckId = await seedDeck(page, `Deck stats height ${testInfo.project.name} ${Date.now().toString(36)}`, [
    { name: "Fixture Art 01", quantity: 2, oracleId: artOracleId, printingId: artPrintingId },
    { name: "Unknown fixture card", quantity: 1, unresolved: true },
  ]);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`/#decks/${deckId}`);
  await expect(page.locator(".deck-content")).toBeVisible();
  const pinned = page.locator(".deck-stats-pinned");
  await page.getByRole("button", { name: "Deck stats", exact: true }).click();
  await expect(pinned).toBeVisible();
  const collection = page.getByRole("button", { name: "Collection", exact: true });
  if ((await collection.getAttribute("aria-pressed")) !== "true") await collection.click();
  await expect(page.locator("#deck-collection-panel")).toBeVisible();
  const bothOpen = await panelBox(pinned);
  expect(bothOpen.height).toBeLessThanOrEqual(180);

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(pinned).toBeVisible();
  expect(await pinned.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1),
  ).toBe(true);
});

test("Deck stats waits for facts, stays absent when empty, and omits gap notes", async ({ page }) => {
  const knownDeckId = await seedDeck(page, `Deck stats facts ${Date.now().toString(36)}`, [
    { name: "Fixture Art 01", quantity: 1, oracleId: artOracleId, printingId: artPrintingId },
  ]);
  const emptyDeckId = await seedDeck(page, `Deck stats empty ${Date.now().toString(36)}`, []);
  const unknownDeckId = await seedDeck(page, `Deck stats unknown ${Date.now().toString(36)}`, [
    { name: "Unknown fixture card", quantity: 2, unresolved: true },
  ]);
  const factsPattern = /\/api\/decks\/[^/]+\/versions\/[^/]+\/facts$/;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(factsPattern, async (route) => {
    const response = await route.fetch();
    await gate;
    await route.fulfill({ response });
  });
  await page.goto(`/#decks/${knownDeckId}`);
  await expect(page.locator(".deck-content")).toBeVisible();
  const trigger = page.getByRole("button", { name: "Deck stats", exact: true });
  await expect(trigger).toHaveCount(0);
  release();
  await expect(trigger).toBeVisible();
  await page.unroute(factsPattern);

  await page.goto(`/#decks/${emptyDeckId}`);
  await expect(page.locator(".deck-content")).toBeVisible();
  await expect(page.getByRole("button", { name: "Deck stats", exact: true })).toHaveCount(0);

  await page.goto(`/#decks/${unknownDeckId}`);
  await expect(page.locator(".deck-content")).toBeVisible();
  await page.getByRole("button", { name: "Deck stats", exact: true }).focus();
  const panel = page.locator(".deck-stats-popover");
  await expect(panel).toBeVisible();
  await expect(panel.getByText(/missing catalog facts|unknown/i)).toHaveCount(0);

  await page.route(factsPattern, (route) => route.fulfill({ status: 500, json: { error: "fixture facts failure" } }));
  const failedDeckId = await seedDeck(page, `Deck stats failure ${Date.now().toString(36)}`, [
    { name: "Fixture Art 01", quantity: 1, oracleId: artOracleId, printingId: artPrintingId },
  ]);
  await page.goto(`/#decks/${failedDeckId}`);
  await expect(page.locator(".deck-content")).toBeVisible();
  await expect(page.getByRole("button", { name: "Deck stats", exact: true })).toHaveCount(0);
  await page.unroute(factsPattern);
});

test("Deck stats stays mounted while a deck edit is pending and reflects the draft after saving", async ({
  page,
}, testInfo) => {
  const title = `Deck stats pending ${testInfo.project.name} ${Date.now().toString(36)}`;
  const deckId = await seedDeck(page, title, [
    { name: "Fixture Art 01", quantity: 1, oracleId: artOracleId, printingId: artPrintingId },
  ]);
  await page.goto(`/#decks/${deckId}`);
  await openEditableList(page);
  await expect(page.locator(".deck-content")).toBeVisible();
  const trigger = page.getByRole("button", { name: "Deck stats", exact: true });
  await expect(trigger).toBeVisible();

  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let held = false;
  await page.route(/\/api\/decks\/[^/]+\/versions$/, async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    held = true;
    const response = await route.fetch();
    await gate;
    await route.fulfill({ response });
  });

  const increase = page.getByRole("button", { name: "Increase Fixture Art 01 quantity" });
  await increase.focus();
  await increase.press("Enter");
  await expect.poll(() => held).toBe(true);
  // Hiding stats mid-save changed the page height and moved the row under the pointer.
  await expect(trigger).toBeVisible();
  // The list is scrolled to the row; focusing the header trigger would scroll it into
  // view, and that scroll closes the preview before it opens.
  await trigger.scrollIntoViewIfNeeded();
  await trigger.focus();
  const panel = page.locator(".deck-stats-popover");
  await expect(panel).toBeVisible();
  await expect(panel.getByTitle("2 green cards")).toBeVisible();
  release();
  await expect(trigger).toBeVisible({ timeout: 15000 });
  await expect(panel.getByTitle("2 green cards")).toBeVisible();
  await page.keyboard.press("Escape");
  await page.unrouteAll({ behavior: "wait" });
});

test("Deck stats button is larger than the three-dots button, and pinned stats reset for another deck @mobile", async ({
  page,
}, testInfo) => {
  const entry = { name: "Fixture Art 01", quantity: 1, oracleId: artOracleId, printingId: artPrintingId };
  const firstName = `Deck stats size ${testInfo.project.name} ${Date.now().toString(36)}`;
  const secondName = `Deck stats other ${testInfo.project.name} ${Date.now().toString(36)}`;
  const first = await seedDeck(page, firstName, [entry]);
  const second = await seedDeck(page, secondName, [entry]);
  for (const width of [1280, 700]) {
    await page.setViewportSize({ width, height: 800 });
    await page.goto(`/#decks/${first}`);
    const trigger = page.getByRole("button", { name: "Deck stats", exact: true });
    const dots = page.getByRole("button", { name: "Deck actions", exact: true });
    await expect(trigger).toBeVisible();
    const [a, b] = [await panelBox(trigger), await panelBox(dots)];
    // #980 makes the stats button the header's larger control while the ⋮ keeps its size.
    expect(a.width).toBeGreaterThan(b.width);
    expect(a.height).toBeGreaterThanOrEqual(44);
    expect(Math.abs(a.y + a.height / 2 - (b.y + b.height / 2))).toBeLessThan(1);
    const [ra, rb] = await Promise.all(
      [trigger, dots].map((button) =>
        button.evaluate((element) => {
          const style = getComputedStyle(element);
          return [style.borderRadius, style.borderTopWidth, style.borderTopColor, style.backgroundColor];
        }),
      ),
    );
    expect(ra).toEqual(rb);
  }
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`/#decks/${first}`);
  const trigger = page.getByRole("button", { name: "Deck stats", exact: true });
  await trigger.click();
  await expect(page.locator(".deck-stats-pinned")).toBeVisible();
  await page.evaluate((id) => {
    window.location.hash = `#decks/${id}`;
  }, second);
  await expect(page.locator(".deck-stats-pinned")).toHaveCount(0);
  // A pointer left over the button may still preview, but nothing stays pinned.
  await expect(page.getByRole("button", { name: "Deck stats", exact: true })).not.toHaveAttribute(
    "aria-controls",
    "deck-stats-pinned",
  );

  // Leaving for the library and reopening the same deck starts unpinned again.
  await trigger.click();
  await expect(page.locator(".deck-stats-pinned")).toBeVisible();
  await page.getByRole("button", { name: "Back to decks", exact: true }).click();
  await expect(page.locator(".deck-library")).toBeVisible();
  await page.locator(".deck-tile").filter({ hasText: secondName }).first().click();
  await expect(page.locator(".deck-content")).toBeVisible();
  await expect(page.locator(".deck-stats-pinned")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Deck stats", exact: true })).toHaveAttribute("aria-expanded", "false");
});

test("deck stats popover and organization close on deck re-entry", async ({ page }, testInfo) => {
  const title = `Re-entry ${testInfo.project.name} ${Date.now().toString(36)}`;
  const id = await seedDeck(page, title, [
    { name: "Fixture Art 01", quantity: 1, oracleId: artOracleId, printingId: artPrintingId },
  ]);
  await page.goto(`/#decks/${id}`);
  const organize = page.getByRole("button", { name: "Sort, filter, and group cards" });
  await organize.click();
  await page.getByLabel("Sort by").selectOption("type");
  await page.getByRole("button", { name: "Deck stats", exact: true }).click();
  await expect(page.locator(".deck-stats-pinned")).toBeVisible();
  await page.getByRole("button", { name: "Back to decks", exact: true }).click();
  await page.locator(".deck-tile").filter({ hasText: title }).first().click();
  await expect(organize).toHaveAttribute("aria-expanded", "false");
  await expect(page.locator(".deck-stats-pinned")).toHaveCount(0);
  await organize.click();
  await expect(page.getByLabel("Sort by")).toHaveValue("type");
});

test("deck navigation asks before leaving a failed draft and keeps it when the save fails again", async ({
  page,
}, testInfo) => {
  const title = `Failed re-entry ${testInfo.project.name} ${Date.now().toString(36)}`;
  const id = await seedDeck(page, title, [
    { name: "Fixture Art 01", quantity: 1, oracleId: artOracleId, printingId: artPrintingId },
  ]);
  await page.goto(`/#decks/${id}`);
  await openEditableList(page, { autoSave: false });
  let saveAttempts = 0;
  await page.route(`**/api/decks/${id}/versions`, (route) => {
    if (route.request().method() !== "POST") return route.continue();
    saveAttempts += 1;
    return route.fulfill({ status: 500, json: { error: "Fixture save failure" } });
  });
  const increase = page.getByRole("button", { name: "Increase Fixture Art 01 quantity" });
  await increase.focus();
  await increase.press("Enter");
  await clickBuildSave(page);
  await expect(page.locator(".deck-save-failure")).toBeVisible();
  await page.evaluate(() => {
    window.location.hash = "#decks";
  });
  // The failed draft is still unsaved, so leaving asks; a second failed Save keeps it on the deck.
  const dialog = page.getByRole("dialog", { name: "Unsaved changes" });
  await dialog.getByRole("button", { name: "Save", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect.poll(() => saveAttempts).toBe(2);
  await expect(page).toHaveURL(new RegExp(`#decks/${id}$`));
  await expect(page.locator(".deck-save-failure")).toBeVisible();
  await expect(page.locator(".deck-entry-row").filter({ hasText: "Fixture Art 01" })).toContainText("2");
  await expect(page.getByRole("button", { name: "Search options", exact: true })).toHaveAttribute(
    "aria-expanded",
    "false",
  );
});

test("Deck entry quantity sits centered between the minus and plus buttons @mobile", async ({ page }, testInfo) => {
  const deckId = await seedDeck(page, `Deck quantity ${testInfo.project.name} ${Date.now().toString(36)}`, [
    { name: "Quantity fixture one", quantity: 1, unresolved: true },
    { name: "Quantity fixture ten", quantity: 10, unresolved: true },
    { name: "Quantity fixture hundred", quantity: 100, unresolved: true },
  ]);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`/#decks/${deckId}`);
  await openEditableList(page);
  await expect(page.locator(".deck-entry-edit-controls")).toHaveCount(3);
  const gaps = await page.locator(".deck-entry-edit-controls").evaluateAll((controls) =>
    controls.map((control) => {
      const [minus, plus] = control.querySelectorAll(":scope > button");
      const text = document.createRange();
      text.selectNodeContents(control.querySelector(".deck-entry-quantity-trigger") as Element);
      const box = text.getBoundingClientRect();
      return [
        box.left - (minus as Element).getBoundingClientRect().right,
        (plus as Element).getBoundingClientRect().left - box.right,
      ];
    }),
  );
  for (const [left = 0, right = 0] of gaps) expect(Math.abs(left - right)).toBeLessThan(1);
});

test("deck stats popover matches the pinned box and keeps its labels separate", async ({ page }) => {
  const deckId = await seedDeck(page, `Deck stats width ${Date.now().toString(36)}`, [
    {
      name: "Fixture Lore",
      quantity: 4,
      oracleId: "40000000-0000-4000-8000-000000000011",
      printingId: "30000000-0000-4000-8000-000000000011",
    },
    {
      name: "Fixture Tongue",
      quantity: 8,
      oracleId: "40000000-0000-4000-8000-000000000012",
      printingId: "30000000-0000-4000-8000-000000000012",
    },
    {
      name: "Fixture Hush",
      quantity: 8,
      oracleId: "40000000-0000-4000-8000-000000000013",
      printingId: "30000000-0000-4000-8000-000000000014",
    },
  ]);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`/#decks/${deckId}`);
  await expect(page.locator(".deck-content")).toBeVisible();
  const trigger = page.getByRole("button", { name: "Deck stats", exact: true });
  const panel = page.locator(".deck-stats-popover");
  const pinned = page.locator(".deck-stats-pinned");
  await expect(trigger).toBeVisible();

  // Pin first, then hover-preview, so both surfaces are measured on one page.
  await trigger.click();
  await expect(pinned).toBeVisible();
  await expect(pinned.getByTitle("16 blue cards")).toBeVisible();
  const measure = (locator: Locator) =>
    locator.locator(".deck-stats").evaluate((element) => element.getBoundingClientRect().width);
  const pinnedContentWidth = await measure(pinned);
  await trigger.click();
  await expect(pinned).toHaveCount(0);
  await trigger.evaluate((element) => (element as HTMLElement).blur());
  await trigger.focus();
  await expect(panel).toBeVisible();
  const popoverContentWidth = await measure(panel);
  expect(Math.abs(popoverContentWidth - pinnedContentWidth)).toBeLessThanOrEqual(1);
  expectNoOverlap(await textRects(panel.locator(".deck-stats-curve-label")), "curve labels at 1280");
  expectNoOverlap(await textRects(panel.locator(".deck-stats-legend-name")), "legend names at 1280");

  for (const width of [1024, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`/#decks/${deckId}`);
    await expect(page.locator(".deck-content")).toBeVisible();
    await trigger.evaluate((element) => (element as HTMLElement).blur());
    await trigger.focus();
    await expect(panel).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    expect(await panel.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
    expectNoOverlap(await textRects(panel.locator(".deck-stats-curve-label")), `curve labels at ${width}`);
    expectNoOverlap(await textRects(panel.locator(".deck-stats-legend-name")), `legend names at ${width}`);
    await page.keyboard.press("Escape");
  }

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/#decks/${deckId}`);
  await expect(page.locator(".deck-content")).toBeVisible();
  await trigger.evaluate((element) => (element as HTMLElement).blur());
  await trigger.focus();
  await expect(panel).toBeVisible();
  const narrow = await panelBox(panel);
  expect(narrow.x).toBeGreaterThanOrEqual(0);
  expect(narrow.x + narrow.width).toBeLessThanOrEqual(390);
  expect(await panel.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
  expectNoOverlap(await textRects(panel.locator(".deck-stats-curve-label")), "curve labels at 390");
});
