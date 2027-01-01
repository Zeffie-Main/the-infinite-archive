import { randomUUID } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Locator, test } from "@playwright/test";
import type { DeckEntryCatalogFactsResponse } from "../../packages/shared/src/index.js";
import { seedDeck, seedDeckEntries } from "./build-seed.js";

/** Card centres (height) of a fan, in DOM order: a turned card's box grows, but its centre is where the card sits. */
const tops = (cards: Locator) =>
  cards.evaluateAll((els) =>
    els.map((el) => {
      const box = el.getBoundingClientRect();
      return Math.round((box.top + box.height / 2) * 10) / 10;
    }),
  );

/** An arch: the centre card is highest and each card is lower than the one nearer the centre. */
function expectArch(cardTops: number[]) {
  const last = cardTops.length - 1;
  for (let i = 0; i < last; i++) {
    if (i + 1 <= last / 2) expect(cardTops[i], `card ${i} below card ${i + 1}`).toBeGreaterThan(cardTops[i + 1]!);
    else if (i >= last / 2) expect(cardTops[i], `card ${i + 1} below card ${i}`).toBeLessThan(cardTops[i + 1]!);
  }
  // An even hand has two centre cards, level with each other.
  if (last % 2) expect(Math.abs(cardTops[(last - 1) / 2]! - cardTops[(last + 1) / 2]!)).toBeLessThan(1.5);
}

test("Build Playtest plays and taps a land, advances, undoes and resets @mobile", async ({ page }, testInfo) => {
  const title = `Practice ${randomUUID()}`;
  const { deckId } = await seedDeckEntries(page, title, [
    {
      name: "Island",
      board: "mainboard",
      quantity: 10,
      oracleId: "50000000-0000-4000-8000-000000000001",
      printingId: "50000000-0000-4000-8000-000000000003",
    },
  ]);
  await page.goto(`/#decks/${deckId}`);
  const build = page.getByRole("button", { name: "Build mode", exact: true });
  const entry = page.getByRole("button", { name: "Playtest", exact: true });
  const playtest = page.getByRole("dialog", { name: "Playtest", exact: true });
  const button = (name: string) => playtest.getByRole("button", { name, exact: true });
  const hand = playtest.getByRole("region", { name: "Hand", exact: true });
  const battlefield = playtest.getByRole("region", { name: "Battlefield", exact: true });
  const turn = playtest.getByRole("button", { name: /^Turn \d+, next turn$/ });
  const menu = page.getByRole("dialog", { name: "Game menu", exact: true });
  const chooseFromMenu = async (name: string) => {
    await button("Game menu").click();
    await menu.getByRole("button", { name, exact: true }).click();
  };

  await expect(build).toHaveAttribute("aria-pressed", "false");
  await expect(entry).toBeVisible();
  await entry.click();
  // Opening Playtest deals at once: no Start button, no deck list.
  await expect(button("Start")).toHaveCount(0);
  const opening = playtest.getByRole("group", { name: "Opening hand" });
  const heading = playtest.getByRole("heading", { name: title });
  const opener = opening.getByRole("button", { name: "Island", exact: true });
  await expect(opener).toHaveCount(7);
  await expect(opener.first()).toHaveCSS("transform", /matrix/);
  expect((await opener.first().boundingBox())!.width).toBeGreaterThanOrEqual(144);
  // Fan stacking: each card overlaps the one on its left, so the rightmost sits on top.
  const stack = (cards: Locator) =>
    cards.evaluateAll((els) => els.map((el) => Number(getComputedStyle(el.closest(".playtest-card-slot")!).zIndex)));
  const openingStack = await stack(opener);
  expect(openingStack).toEqual([...openingStack].sort((x, y) => x - y));
  expect(new Set(openingStack).size).toBe(7);
  if (testInfo.project.name === "chromium-desktop") {
    await opener.nth(2).hover();
    await expect
      .poll(async () => {
        const z = await stack(opener);
        return z[2]! > z[3]!;
      })
      .toBe(true);
    await page.mouse.move(5, 5);
  }
  await expect.poll(async () => tops(opener).then((t) => t[3]! < t[2]! && t[2]! < t[1]! && t[1]! < t[0]!)).toBe(true);
  expectArch(await tops(opener));
  await heading.press("m");
  await heading.press("m");
  await expect(button("Keep Hand")).toBeDisabled();
  await heading.press("Enter");
  await expect(opening).toBeVisible();
  const selected = opener.nth(3);
  await selected.focus();
  const before = (await selected.boundingBox())!.y;
  await selected.press("Space");
  await expect(selected).toHaveAttribute("aria-pressed", "true");
  await expect.poll(async () => (await selected.boundingBox())!.y).toBeLessThan(before);
  await expect(button("Keep Hand")).toBeEnabled();
  await heading.press("Enter");
  await expect(hand.getByRole("heading")).toHaveText("Hand (6)");
  const handCards = hand.getByRole("button", { name: "Island", exact: true });
  const handStack = await stack(handCards);
  expect(handStack).toEqual([...handStack].sort((x, y) => x - y));
  expect(new Set(handStack).size).toBe(6);
  await expect.poll(async () => tops(handCards).then((t) => t[2]! < t[1]! && t[1]! < t[0]!)).toBe(true);
  expectArch(await tops(handCards));
  if (testInfo.project.name === "chromium-desktop") {
    // Hovering raises a card a little but keeps its tilt and its place in the stack.
    await handCards.nth(2).hover({ position: { x: 8, y: 40 } });
    await expect
      .poll(() => handCards.nth(2).evaluate((el) => new DOMMatrix(getComputedStyle(el).transform).b))
      .not.toBe(0);
    const hovered = await stack(handCards);
    expect(hovered[2]).toBeLessThan(hovered[3]!);
    // The fan re-centres when a card leaves; park the pointer so no other hand card slides under it and takes the preview.
    await page.mouse.move(640, 200);
  }
  await hand.getByRole("button", { name: "Island", exact: true }).last().press("Enter");
  const land = battlefield.getByRole("button", { name: "Island", exact: true });
  await expect(land).toBeFocused();
  await land.press("t");
  await expect(battlefield.getByRole("button", { name: "Island, tapped" })).toBeVisible();
  await expect(battlefield.locator("[data-tapped=true]")).toHaveCSS("rotate", "90deg");
  // The turn button sits under the menu button and shows only the number.
  await expect(turn).toHaveText("1");
  await turn.click();
  await expect(turn).toHaveText("2");
  await expect(land).toBeVisible();
  await expect(hand.getByRole("heading")).toHaveText("Hand (6)");
  await chooseFromMenu("Undo");
  await expect(hand.getByRole("heading")).toHaveText("Hand (5)");

  if (testInfo.project.name === "chromium-desktop") {
    // A single click untaps (and taps) a battlefield card.
    await battlefield.getByRole("button", { name: "Island, tapped" }).click();
    await expect(land).toBeVisible();
    const from = hand.getByRole("button", { name: "Island", exact: true }).nth(2);
    const source = (await from.boundingBox())!;
    const target = (await battlefield.boundingBox())!;
    // Grab the left edge: the card to its right overlaps the middle.
    await page.mouse.move(source.x + source.width * 0.12, source.y + source.height * 0.25);
    await page.mouse.down();
    await page.mouse.move(target.x + target.width / 2, target.y + target.height / 2, { steps: 8 });
    await page.mouse.up();
    await expect(land).toHaveCount(2);
    await expect(hand.getByRole("heading")).toHaveText("Hand (4)");

    // The whole screen is the table: a field card dropped in the far corner stays exactly there.
    const dragged = battlefield.locator("[data-playtest-card]").first();
    const start = (await dragged.boundingBox())!;
    await page.mouse.move(start.x + start.width / 2, start.y + start.height / 2);
    await page.mouse.down();
    await page.mouse.move(target.x + 40, target.y + 40, { steps: 8 });
    await page.mouse.up();
    const placed = (await dragged.boundingBox())!;
    expect(placed.x).toBeLessThan(start.x - 50);
    expect(placed.y).toBeLessThan(start.y - 50);
    expect(placed.y).toBeLessThan(target.y + 200);
    await dragged.click();
    await expect(battlefield.getByRole("button", { name: "Island, tapped" })).toHaveCount(1);
    await dragged.click();
    await expect(battlefield.getByRole("button", { name: "Island, tapped" })).toHaveCount(0);
    // F flips the hovered card face-down (no name), the preview shows the back, F again turns it up.
    await dragged.hover();
    await page.keyboard.press("f");
    await expect(battlefield.getByRole("button", { name: "Face-down card" })).toHaveCount(1);
    await expect(battlefield.locator(".playtest-card-back")).toHaveCount(1);
    await expect(playtest.locator(".playtest-preview .playtest-card-back")).toBeVisible();
    await page.keyboard.press("f");
    await expect(land).toHaveCount(2);
    // Library shows card backs with a count; zones are clipped at the bottom edge but stay reachable.
    const library = playtest.getByRole("region", { name: "Library", exact: true });
    await expect(library.locator(".playtest-card-back")).toBeVisible();
    await expect(library.getByRole("heading")).toHaveText(/^Library \(\d+\)$/);
    const back = (await library.locator(".playtest-card-back").boundingBox())!;
    expect(back.y + back.height).toBeGreaterThan(page.viewportSize()!.height);

    const firstLand = land.first();
    await firstLand.press("Shift+F10");
    const actions = page.getByRole("menu", { name: "Island actions" });
    await actions.getByRole("menuitem", { name: "Add +1/+1 counter" }).click();
    await expect(firstLand.getByText("1 × +1/+1")).toBeVisible();
    await firstLand.press("Shift+F10");
    await actions.getByRole("menuitem", { name: "Add another counter…" }).click();
    const counter = page.getByRole("dialog", { name: "Add a counter" });
    await counter.getByRole("textbox", { name: "Counter name" }).fill("Charge");
    await counter.getByRole("textbox", { name: "Counter name" }).press("Enter");
    await expect(counter).toHaveCount(0);
    await expect(firstLand.getByText("1 × Charge")).toBeVisible();
    await firstLand.click({ button: "right" });
    await expect(actions).toBeVisible();
    await actions.press("Escape");
    await expect(actions).toHaveCount(0);
    await expect(firstLand).toBeFocused();
  }

  const landWidth = (await battlefield.getByRole("button").first().boundingBox())!.width;
  await button("Game menu").click();
  await menu.getByRole("button", { name: "Preferences" }).click();
  const preferences = page.getByRole("dialog", { name: "Preferences" });
  const size = preferences.getByRole("slider", { name: "Card size" });
  await expect(size).toHaveValue("100");
  const snap = preferences.getByRole("checkbox", { name: "Snap to grid" });
  await expect(snap).toBeChecked();
  // A global `.decks-actions input` rule once shrank both controls to a pixel: they must be real, clickable boxes.
  expect((await size.boundingBox())!.height).toBeGreaterThan(8);
  expect((await snap.boundingBox())!.width).toBeGreaterThan(8);
  await size.press("End");
  await expect(size).toHaveValue("160");
  await size.press("Escape");
  await expect(preferences).toHaveCount(0);
  expect((await battlefield.getByRole("button").first().boundingBox())!.width).toBeGreaterThan(landWidth);
  expect(await page.evaluate(() => localStorage.getItem("playtest-card-size"))).toBe("160");

  // Exit is the last, red item of the game menu, not a button on the board.
  await expect(button("Exit")).toHaveCount(0);
  await button("Game menu").click();
  const exit = menu.getByRole("button", { name: "Exit", exact: true });
  await expect(exit).toHaveClass(/sheet-option--danger/);
  await exit.click();
  await expect(build).toHaveAttribute("aria-pressed", "false");
  await expect(entry).toBeFocused();
  await build.click();
  await expect(build).toHaveAttribute("aria-pressed", "true");
  await expect(entry).toBeVisible();
  const tabs = page.getByRole("tablist", { name: "Build sections" });
  await expect(tabs.getByRole("tab")).toHaveCount(2);
  const scroll = await page.evaluate(() => window.scrollY);
  await entry.press("Enter");
  // Re-entering always begins a fresh game: the opening hand screen again, an empty board.
  await expect(battlefield).toHaveCount(0);
  await expect(opening).toBeVisible();
  await expect(opener).toHaveCount(7);
  await expect(battlefield).toHaveCount(0);
  await button("Keep Hand").click();
  await expect(hand.getByRole("heading")).toHaveText("Hand (7)");
  await expect(battlefield.getByRole("button")).toHaveCount(0);
  // Axe reads colours, so let the board fade-in finish first.
  await page.evaluate(() => Promise.all(document.getAnimations().map((animation) => animation.finished)));
  const axe = await new AxeBuilder({ page }).include("#build-playtest").analyze();
  expect(axe.violations).toEqual([]);
  await page.keyboard.press("Escape");
  await expect(build).toHaveAttribute("aria-pressed", "true");
  await expect(entry).toBeFocused();
  expect(await page.evaluate(() => window.scrollY)).toBe(scroll);

  await entry.press("Enter");
  await button("Keep Hand").click();
  await chooseFromMenu("New game");
  await expect(opening).toBeVisible();
  await expect(opener).toHaveCount(7);
  await expect(battlefield).toHaveCount(0);
});

test("Build Playtest puts a dragged card back when the drag is interrupted", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "chromium-desktop", "Pointer drags run on the desktop project.");
  const { deckId } = await seedDeckEntries(page, `Interrupted ${randomUUID()}`, [
    {
      name: "Island",
      board: "mainboard",
      quantity: 12,
      oracleId: "50000000-0000-4000-8000-000000000001",
      printingId: "50000000-0000-4000-8000-000000000003",
    },
  ]);
  await page.goto(`/#decks/${deckId}`);
  await page.getByRole("button", { name: "Playtest", exact: true }).click();
  const playtest = page.getByRole("dialog", { name: "Playtest", exact: true });
  await playtest.getByRole("button", { name: "Keep Hand" }).click();
  const handCards = playtest
    .getByRole("region", { name: "Hand", exact: true })
    .getByRole("button", { name: "Island", exact: true });
  const fieldCards = playtest.getByRole("region", { name: "Battlefield", exact: true }).locator("[data-playtest-card]");
  const dragging = playtest.locator(".playtest-card--dragging");
  const viewport = page.viewportSize()!;
  await page.evaluate(() => Promise.all(document.getAnimations().map((animation) => animation.finished)));
  const lift = async () => {
    const box = (await handCards.nth(3).boundingBox())!;
    await page.mouse.move(box.x + box.width * 0.12, box.y + box.height * 0.25);
    await page.mouse.down();
    await page.mouse.move(viewport.width * 0.4, viewport.height * 0.35, { steps: 8 });
    await expect(dragging).toHaveCount(1);
  };

  // Another window takes the focus: either the page hears about it, or it only loses the captured pointer.
  for (const interrupt of ["blur", "capture"] as const) {
    await lift();
    await page.evaluate((kind) => {
      if (kind === "blur") window.dispatchEvent(new Event("blur"));
      else document.querySelector(".playtest-card--dragging")!.releasePointerCapture(1);
    }, interrupt);
    await page.mouse.move(viewport.width * 0.45, viewport.height * 0.3);
    await expect(dragging).toHaveCount(0);
    await page.mouse.up();
    await expect(handCards).toHaveCount(7);
    await expect(fieldCards).toHaveCount(0);
    await playtest.getByRole("button", { name: "Game menu", exact: true }).click();
    await page.keyboard.press("Escape");
  }

  // The same card can be played afterwards.
  await lift();
  await page.mouse.up();
  await expect(fieldCards).toHaveCount(1);
});

test("Build Playtest stacks the table, previews on the far side, centres the command label and obeys settings", async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== "chromium-desktop", "Pointer drags and hover run on the desktop project.");
  const island = {
    name: "Island",
    oracleId: "50000000-0000-4000-8000-000000000001",
    printingId: "50000000-0000-4000-8000-000000000003",
  };
  const { deckId } = await seedDeckEntries(page, `Table ${randomUUID()}`, [
    { ...island, board: "mainboard", quantity: 12 },
    { ...island, board: "commander", quantity: 1 },
  ]);
  await page.goto(`/#decks/${deckId}`);
  await page.getByRole("button", { name: "Playtest", exact: true }).click();
  const playtest = page.getByRole("dialog", { name: "Playtest", exact: true });
  await playtest.getByRole("button", { name: "Keep Hand" }).click();
  const hand = playtest.getByRole("region", { name: "Hand", exact: true });
  const battlefield = playtest.getByRole("region", { name: "Battlefield", exact: true });
  const command = playtest.getByRole("region", { name: "Command zone", exact: true });
  const library = playtest.getByRole("region", { name: "Library", exact: true });
  const handCards = hand.getByRole("button", { name: "Island", exact: true });
  const fieldCards = battlefield.locator("[data-playtest-card]");
  const commander = command.locator("[data-playtest-card]");
  const preview = playtest.locator(".playtest-preview");
  const layer = (selector: string) => playtest.locator(selector).evaluate((el) => Number(getComputedStyle(el).zIndex));
  const viewport = page.viewportSize()!;
  await page.evaluate(() => Promise.all(document.getAnimations().map((animation) => animation.finished)));

  // The command label is centred over its zone and has no count (the tax coin is the commander's count).
  await expect(command.getByRole("heading")).toHaveText("Command zone");
  await expect(library.getByRole("heading")).toHaveText(/^Library \(\d+\)$/);
  const zone = (await command.boundingBox())!;
  const label = (await command.getByRole("heading").getByRole("button").boundingBox())!;
  expect(Math.abs(label.x + label.width / 2 - (zone.x + zone.width / 2))).toBeLessThan(2);

  // Corners: the JPEGs carry square, white corners, so the face clips them with a rounded overflow.
  const face = hand.locator(".playtest-card-face").first();
  await expect(face).toHaveCSS("overflow", "hidden");
  expect(await face.evaluate((el) => parseFloat(getComputedStyle(el).borderTopLeftRadius))).toBeGreaterThan(6);

  // One stacking order at rest: zones < field cards < hand; a dragged card from any zone is above all of them.
  expect(await layer(".playtest-zones")).toBeLessThan(await layer(".playtest-battlefield"));
  expect(await layer(".playtest-battlefield")).toBeLessThan(await layer(".playtest-hand"));
  const rest = (await commander.boundingBox())!;
  await page.mouse.move(rest.x + rest.width / 2, rest.y + rest.height / 3);
  await expect(preview).toHaveAttribute("data-side", "left");
  const previewBox = (await preview.boundingBox())!;
  expect(previewBox.x + previewBox.width).toBeLessThan(rest.x);
  await page.mouse.down();
  await page.mouse.move(viewport.width / 2, viewport.height / 2, { steps: 8 });
  await expect(playtest.locator(".playtest-card--dragging")).toHaveCount(1);
  const dragging = await layer(".playtest-zones");
  expect(dragging).toBeGreaterThan(await layer(".playtest-hand"));
  expect(dragging).toBeGreaterThan(await layer(".playtest-battlefield"));
  const dragged = (await commander.boundingBox())!;
  expect(dragged.x).toBeLessThan(rest.x - 100);
  await page.mouse.up();
  await expect(playtest.locator(".playtest-card--dragging")).toHaveCount(0);
  await expect(fieldCards).toHaveCount(1);
  await expect(command.locator("[data-playtest-card]")).toHaveCount(0);

  // Settings are real. Snap on by default: a dropped card lands on a half-card grid.
  const place = async (index: number, to: { x: number; y: number }) => {
    const card = handCards.nth(index);
    const box = (await card.boundingBox())!;
    const grab = { x: box.x + box.width * 0.12, y: box.y + box.height * 0.25 };
    await page.mouse.move(grab.x, grab.y);
    await page.waitForTimeout(300);
    // A hand card drags upright, so the grab is measured from its untilted slot.
    const settled = (await card.locator("xpath=..").boundingBox())!;
    const offset = { x: settled.x + settled.width / 2 - grab.x, y: settled.y + settled.height / 2 - grab.y };
    await page.mouse.down();
    await page.mouse.move(to.x, to.y, { steps: 8 });
    await page.mouse.up();
    return { offset };
  };
  const centreOf = async (card: Locator) => {
    const box = (await card.boundingBox())!;
    return { x: box.x + box.width / 2, y: box.y + box.height / 2, width: box.width };
  };
  await place(3, { x: viewport.width * 0.31, y: viewport.height * 0.27 });
  const snapped = await centreOf(fieldCards.nth(1));
  const cell = snapped.width / 2;
  expect(Math.abs(snapped.x / cell - Math.round(snapped.x / cell))).toBeLessThan(0.03);

  const smallField = snapped.width;
  const smallLibrary = (await library.locator(".playtest-card-back").boundingBox())!.width;
  await playtest.getByRole("button", { name: "Game menu" }).click();
  await page.getByRole("dialog", { name: "Game menu" }).getByRole("button", { name: "Preferences" }).click();
  const preferences = page.getByRole("dialog", { name: "Preferences" });
  await preferences.getByRole("slider", { name: "Card size" }).fill("140");
  await preferences.getByRole("checkbox", { name: "Snap to grid" }).uncheck();
  await expect(preferences.getByRole("checkbox", { name: "Snap to grid" })).not.toBeChecked();
  await preferences.getByRole("button", { name: "Close" }).click();
  await expect(preferences).toHaveCount(0);
  const bigField = (await centreOf(fieldCards.nth(1))).width;
  expect(bigField / smallField).toBeGreaterThan(1.35);
  expect(bigField / smallField).toBeLessThan(1.45);
  expect((await library.locator(".playtest-card-back").boundingBox())!.width / smallLibrary).toBeGreaterThan(1.35);
  const bigHand = (await handCards.nth(3).boundingBox())!;
  expect(bigHand.width).toBeGreaterThan(smallField * 1.3);

  // Snap off: the card ends exactly where the pointer carried it.
  const target = { x: viewport.width * 0.62 + 3, y: viewport.height * 0.33 + 5 };
  const { offset } = await place(3, target);
  await expect(fieldCards).toHaveCount(3);
  const exact = await centreOf(fieldCards.nth(2));
  expect(Math.abs(exact.x - (target.x + offset.x))).toBeLessThan(2);
  expect(Math.abs(exact.y - (target.y + offset.y))).toBeLessThan(2);

  // The preview sits on the other half of the screen: a left-half card previews right, a right-half card left.
  await page.mouse.move(5, 5);
  await fieldCards.nth(1).hover();
  await expect(preview).toHaveAttribute("data-side", "right");
  const leftBox = (await fieldCards.nth(1).boundingBox())!;
  expect(leftBox.x + leftBox.width / 2).toBeLessThan(viewport.width / 2);
  expect((await preview.boundingBox())!.x).toBeGreaterThan(leftBox.x + leftBox.width);
  await page.mouse.move(5, 5);
  await fieldCards.nth(2).hover();
  await expect(preview).toHaveAttribute("data-side", "left");
  const rightBox = (await fieldCards.nth(2).boundingBox())!;
  const shown = (await preview.boundingBox())!;
  expect(shown.x + shown.width).toBeLessThan(rightBox.x);

  // A field card dragged into the hand joins the fan and is not left pulled out (lifted, focused or previewed).
  const grabbed = (await centreOf(fieldCards.nth(2)))!;
  await page.mouse.move(grabbed.x, grabbed.y);
  await page.mouse.down();
  const handBox = (await handCards.nth(2).boundingBox())!;
  await page.mouse.move(handBox.x + handBox.width / 2, viewport.height - 40, { steps: 8 });
  await page.mouse.up();
  await expect(fieldCards).toHaveCount(2);
  await expect(handCards).toHaveCount(6);
  await page.mouse.move(viewport.width / 2, 120);
  await expect(playtest.locator(".playtest-card--dragging")).toHaveCount(0);
  await expect(preview).toHaveCount(0);
  await expect(hand.locator(":focus")).toHaveCount(0);
  await expect
    .poll(() =>
      handCards.evaluateAll((els) => els.every((el) => new DOMMatrix(getComputedStyle(el).transform).a <= 1.001)),
    )
    .toBe(true);
});

test("Build Playtest keeps the hand's middle a third across, zone cards hand-sized, and the tax coin beside its count @mobile", async ({
  page,
}) => {
  const island = {
    name: "Island",
    oracleId: "50000000-0000-4000-8000-000000000001",
    printingId: "50000000-0000-4000-8000-000000000003",
  };
  const { deckId } = await seedDeckEntries(page, `Layout ${randomUUID()}`, [
    { ...island, board: "mainboard", quantity: 12 },
    { ...island, board: "commander", quantity: 1 },
  ]);
  await page.goto(`/#decks/${deckId}`);
  await page.getByRole("button", { name: "Playtest", exact: true }).click();
  const playtest = page.getByRole("dialog", { name: "Playtest", exact: true });
  await playtest.getByRole("button", { name: "Keep Hand" }).click();
  const hand = playtest.getByRole("region", { name: "Hand", exact: true });
  const command = playtest.getByRole("region", { name: "Command zone", exact: true });
  const library = playtest.getByRole("region", { name: "Library", exact: true });
  const handCards = hand.locator("[data-playtest-card]");
  const viewport = page.viewportSize()!;
  await page.evaluate(() => Promise.all(document.getAnimations().map((animation) => animation.finished)));

  const centreX = async (count: number) => {
    const box = (await handCards.nth((count - 1) / 2).boundingBox())!;
    return box.x + box.width / 2;
  };
  const boxes = async (cards: Locator) => Promise.all((await cards.all()).map((card) => card.boundingBox()));
  const overlaps = (a: { x: number; y: number; width: number; height: number }, b: typeof a) =>
    a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
  const zoneCards = playtest.locator(".playtest-zone [data-playtest-card]");
  // The middle card sits at one third of the screen for every hand size, and the fan stays off the zone cards.
  for (const count of [7, 3]) {
    if (count === 3) {
      for (let i = 0; i < 4; i++) await handCards.last().press("Enter");
    }
    await expect(handCards).toHaveCount(count);
    await expect.poll(async () => Math.abs((await centreX(count)) - viewport.width / 3)).toBeLessThan(2);
    for (const fan of await boxes(handCards))
      for (const zone of await boxes(zoneCards)) expect(overlaps(fan!, zone!)).toBe(false);
  }

  // Hand, field, library and command cards are one size: the card-size variable's 0.8 base (the slider's 100%).
  const width = (card: Locator) => card.first().evaluate((el) => (el as HTMLElement).offsetWidth);
  const base = Math.min(Math.max(Math.min(viewport.width * 0.1, viewport.height * 0.21), 104), 256) * 0.8;
  const handWidth = await width(handCards);
  expect(Math.abs(handWidth - base)).toBeLessThan(1.5);
  expect(
    Math.abs(
      (await width(
        playtest.getByRole("region", { name: "Battlefield", exact: true }).locator("[data-playtest-card]"),
      )) - handWidth,
    ),
  ).toBeLessThan(1);
  expect(Math.abs((await width(library.locator("[data-playtest-card]"))) - handWidth)).toBeLessThan(1);
  expect(Math.abs((await width(command.locator("[data-playtest-card]"))) - handWidth)).toBeLessThan(1);

  // The tax coin is a small tilted SVG with ridges and a rook; its count sits to the right of it, not on it, and the pair is centred over the command card.
  const tax = playtest.getByRole("button", { name: "Commander tax 0" });
  const taxBox = (await tax.boundingBox())!;
  const commandCard = (await command.locator("[data-playtest-card]").boundingBox())!;
  expect(Math.abs(taxBox.x + taxBox.width / 2 - (commandCard.x + commandCard.width / 2))).toBeLessThan(2);
  expect(taxBox.y + taxBox.height).toBeLessThan(commandCard.y);
  await expect(tax.locator(".playtest-coin .coin-rook")).toHaveCount(1);
  await expect(tax.locator(".playtest-coin g")).toHaveAttribute("transform", /rotate\(-20/);
  await expect(tax.locator(".playtest-coin .coin-reeding")).toHaveCount(1);
  const coin = (await tax.locator(".playtest-coin").boundingBox())!;
  expect(coin.width).toBeLessThan(21);
  expect(coin.width).toBeGreaterThan(17);
  const count = (await tax.locator("span").boundingBox())!;
  expect(count.x).toBeGreaterThanOrEqual(coin.x + coin.width - 1);
  await tax.click();
  await expect(playtest.getByRole("button", { name: "Commander tax 1" })).toBeVisible();
});

test("Build Playtest shows mana pips, ringed hover and library drags", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "chromium-desktop", "Pointer drags and hover run on the desktop project.");
  const { deckId } = await seedDeck(page, `Pips ${randomUUID()}`, 10);
  await page.goto(`/#decks/${deckId}`);
  await page.getByRole("button", { name: "Playtest", exact: true }).click();
  const playtest = page.getByRole("dialog", { name: "Playtest", exact: true });
  await playtest.getByRole("button", { name: "Keep Hand" }).click();
  const hand = playtest.getByRole("region", { name: "Hand", exact: true });
  const battlefield = playtest.getByRole("region", { name: "Battlefield", exact: true });
  const library = playtest.getByRole("region", { name: "Library", exact: true });
  const handCards = hand.locator("[data-playtest-card]");
  const fieldCards = battlefield.locator("[data-playtest-card]");
  const viewport = page.viewportSize()!;
  await page.evaluate(() => Promise.all(document.getAnimations().map((animation) => animation.finished)));
  const libraryCount = async () => Number(/\((\d+)\)/.exec((await library.getByRole("heading").textContent())!)![1]);

  // Cost pips: one round 13px symbol each, in a row above the card's top-left corner, hidden while dragging.
  const middle = handCards.nth(3);
  const pips = middle.locator(".playtest-pips");
  await expect(pips).toHaveCount(1);
  expect(
    await pips
      .locator(".mana-symbol")
      .first()
      .evaluate((el) => (el as HTMLElement).offsetWidth),
  ).toBe(13);
  const card = (await middle.boundingBox())!;
  const row = (await pips.boundingBox())!;
  expect(row.y + row.height).toBeLessThanOrEqual(card.y + 3);
  expect(row.x).toBeLessThan(card.x + 20);
  const grab = { x: card.x + card.width * 0.12, y: card.y + card.height * 0.4 };
  await page.mouse.move(grab.x, grab.y);
  await page.mouse.down();
  await page.mouse.move(viewport.width / 2, viewport.height / 3, { steps: 8 });
  await expect(playtest.locator(".playtest-card--dragging")).toHaveCount(1);
  await expect(playtest.locator(".playtest-card--dragging .playtest-pips")).toHaveCount(0);
  await page.mouse.up();
  await expect(fieldCards).toHaveCount(1);

  // Hover: a thin ring and glow of the one accent colour; no other gold is written into the board.
  expect(await playtest.evaluate((el) => getComputedStyle(el).getPropertyValue("--playtest-accent").trim())).toBe(
    "#e3bd63",
  );
  await fieldCards.first().hover();
  const shadow = await fieldCards
    .first()
    .locator(".playtest-card-face")
    .evaluate((el) => getComputedStyle(el).boxShadow);
  expect(shadow).toContain("rgb(227, 189, 99)");
  expect(shadow).toMatch(/0px 0px 0px 2px/);

  // A click draws; a press and drag pulls the top card out face-up and drops it like any card.
  const before = await libraryCount();
  const handBefore = await handCards.count();
  const top = library.locator("[data-playtest-card]");
  await top.click();
  await expect(handCards).toHaveCount(handBefore + 1);
  expect(await libraryCount()).toBe(before - 1);
  // The zone keeps showing a card back after a click draw.
  await expect(library.locator(".playtest-card-back")).toHaveCount(1);
  const topBox = (await top.boundingBox())!;
  await page.mouse.move(topBox.x + topBox.width / 2, topBox.y + 30);
  await page.mouse.down();
  await page.mouse.move(viewport.width * 0.5, viewport.height * 0.4, { steps: 10 });
  const dragging = playtest.locator(".playtest-card--dragging");
  await expect(dragging).toHaveCount(1);
  await expect(dragging.locator(".playtest-card-back")).toHaveCount(0);
  // Mid-drag the count already shows one fewer and the zone still shows the next card's back.
  await expect(library.getByRole("heading")).toHaveText(`Library (${before - 2})`);
  await expect(library.locator(".playtest-card-back")).toHaveCount(1);
  await expect(library.locator(".playtest-library-next")).toBeVisible();
  await page.mouse.up();
  await expect(library.locator(".playtest-card-back")).toHaveCount(1);
  await expect(library.locator(".playtest-card-back")).toBeVisible();
  await expect(fieldCards).toHaveCount(2);
  await expect(handCards).toHaveCount(handBefore + 1);
  expect(await libraryCount()).toBe(before - 2);
  await expect(fieldCards.last()).not.toHaveAttribute("aria-label", /Face-down|Draw a card/);
  await expect(fieldCards.last().locator(".playtest-card-back")).toHaveCount(0);
});

test("Build Playtest straightens a dragged hand card, keeps a dragged field card on top and marquee-selects a group", async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== "chromium-desktop", "Pointer drags run on the desktop project.");
  const island = {
    name: "Island",
    oracleId: "50000000-0000-4000-8000-000000000001",
    printingId: "50000000-0000-4000-8000-000000000003",
  };
  const { deckId } = await seedDeckEntries(page, `Marquee ${randomUUID()}`, [
    { ...island, board: "mainboard", quantity: 20 },
  ]);
  await page.goto(`/#decks/${deckId}`);
  await page.getByRole("button", { name: "Playtest", exact: true }).click();
  const playtest = page.getByRole("dialog", { name: "Playtest", exact: true });
  await playtest.getByRole("button", { name: "Keep Hand" }).click();
  const hand = playtest.getByRole("region", { name: "Hand", exact: true });
  const battlefield = playtest.getByRole("region", { name: "Battlefield", exact: true });
  const handCards = hand.getByRole("button", { name: "Island", exact: true });
  const fieldCards = battlefield.locator("[data-playtest-card]");
  const marked = battlefield.locator('[data-marked="true"]');
  const viewport = page.viewportSize()!;
  await page.evaluate(() => Promise.all(document.getAnimations().map((animation) => animation.finished)));
  const rotation = (card: Locator) =>
    card.evaluate((el) => {
      const { b, c } = new DOMMatrix(getComputedStyle(el).transform);
      return Math.max(Math.abs(b), Math.abs(c));
    });
  const centre = async (card: Locator) => {
    const box = (await card.boundingBox())!;
    return { x: box.x + box.width / 2, y: box.y + box.height / 2, box };
  };
  const slotZ = (card: Locator) => card.evaluate((el) => Number(getComputedStyle(el.parentElement!).zIndex));
  // A ring on the upright button leaves a portrait rectangle behind the rotated card.
  const checkTapCycle = async (cards: Locator[]) => {
    for (const rotation of ["90deg", "none"]) {
      await page.keyboard.press("t");
      for (const card of cards) {
        const face = card.locator(".playtest-card-face");
        await expect(face).toHaveCSS("rotate", rotation);
        await expect(face).toHaveCSS("outline-style", "solid");
        await expect(face).toHaveCSS("outline-width", "2px");
        await expect(card).toHaveCSS("outline-style", "none");
      }
      await expect(fieldCards.nth(2).locator(".playtest-card-face")).toHaveCSS("rotate", "none");
    }
  };

  // A fan card is tilted at rest and upright while it is dragged out of the hand.
  expect(await rotation(handCards.nth(1))).toBeGreaterThan(0.05);
  const first = await centre(handCards.nth(1));
  await page.mouse.move(first.x, first.box.y + first.box.height * 0.3);
  await page.mouse.down();
  await page.mouse.move(viewport.width * 0.25, viewport.height * 0.3, { steps: 8 });
  const lifted = playtest.locator(".playtest-card--dragging");
  await expect(lifted).toHaveCount(1);
  expect(await rotation(lifted)).toBeLessThan(0.001);
  await page.mouse.up();
  await expect(fieldCards).toHaveCount(1);
  for (const x of [0.42, 0.7]) {
    const card = await centre(handCards.nth(3));
    await page.mouse.move(card.box.x + card.box.width * 0.12, card.box.y + card.box.height * 0.25);
    await page.waitForTimeout(300);
    await page.mouse.down();
    await page.mouse.move(viewport.width * x, viewport.height * 0.3, { steps: 8 });
    await page.mouse.up();
  }
  await expect(fieldCards).toHaveCount(3);
  await page.mouse.move(5, viewport.height * 0.6);

  // A marquee over the first two cards marks exactly those two; a click on the bare table clears it.
  const a = await centre(fieldCards.nth(0));
  const b = await centre(fieldCards.nth(1));
  await page.mouse.move(a.box.x - 30, a.box.y - 30);
  await page.mouse.down();
  await page.mouse.move(b.box.x + b.box.width + 10, b.box.y + b.box.height + 10, { steps: 8 });
  await expect(playtest.locator(".playtest-marquee")).toBeVisible();
  await page.mouse.up();
  await expect(playtest.locator(".playtest-marquee")).toHaveCount(0);
  await expect(marked).toHaveCount(2);
  await expect(fieldCards.nth(0)).toHaveAttribute("data-marked", "true");
  await expect(fieldCards.nth(1)).toHaveAttribute("data-marked", "true");
  await expect(fieldCards.nth(2)).not.toHaveAttribute("data-marked");
  await expect(fieldCards.nth(0)).toHaveAccessibleName("Island, selected");
  await checkTapCycle([fieldCards.nth(0), fieldCards.nth(1)]);
  await page.mouse.click(5, viewport.height * 0.6);
  await expect(marked).toHaveCount(0);
  await expect(fieldCards.first().locator(".playtest-card-face")).toHaveCSS("outline-style", "none");

  // Escape clears a selection first (and the playtest stays open).
  await page.mouse.move(a.box.x - 30, a.box.y - 30);
  await page.mouse.down();
  await page.mouse.move(b.box.x + b.box.width + 10, b.box.y + b.box.height + 10, { steps: 8 });
  await page.mouse.up();
  await expect(marked).toHaveCount(2);
  await page.keyboard.press("Escape");
  await expect(marked).toHaveCount(0);
  await expect(playtest).toBeVisible();

  await fieldCards.first().click({ modifiers: ["Shift"] });
  await expect(marked).toHaveCount(1);
  await checkTapCycle([fieldCards.first()]);
  await expect(fieldCards.nth(1).locator(".playtest-card-face")).toHaveCSS("rotate", "none");
  await page.keyboard.press("Escape");
  await expect(marked).toHaveCount(0);

  // A keyboard-focused card still needs a visible ring without a selection.
  await page.mouse.move(5, viewport.height * 0.6);
  await fieldCards.nth(1).press("Shift+Tab");
  await page.keyboard.press("Tab");
  await expect(fieldCards.nth(1)).toBeFocused();
  await checkTapCycle([fieldCards.nth(1)]);
  await expect(fieldCards.nth(1)).toBeFocused();

  // Dragging a marked card moves both marked cards by the same amount, with the dragged one on top.
  await page.mouse.move(a.box.x - 30, a.box.y - 30);
  await page.mouse.down();
  await page.mouse.move(b.box.x + b.box.width + 10, b.box.y + b.box.height + 10, { steps: 8 });
  await page.mouse.up();
  await expect(marked).toHaveCount(2);
  const before = [await centre(fieldCards.nth(0)), await centre(fieldCards.nth(1)), await centre(fieldCards.nth(2))];
  await page.mouse.move(before[0]!.x, before[0]!.y);
  await page.mouse.down();
  await page.mouse.move(before[0]!.x + 60, before[0]!.y + 120, { steps: 8 });
  await expect(playtest.locator(".playtest-card--dragging")).toHaveCount(1);
  // Above every card that stays put, whatever its place in the pile.
  expect(await slotZ(fieldCards.nth(0))).toBeGreaterThanOrEqual(1_000_000_000);
  await page.mouse.up();
  const after = [await centre(fieldCards.nth(0)), await centre(fieldCards.nth(1)), await centre(fieldCards.nth(2))];
  const moved = [after[0]!.x - before[0]!.x, after[0]!.y - before[0]!.y];
  expect(moved[1]).toBeGreaterThan(60);
  expect(Math.abs(after[1]!.x - before[1]!.x - moved[0]!)).toBeLessThan(2);
  expect(Math.abs(after[1]!.y - before[1]!.y - moved[1]!)).toBeLessThan(2);
  expect(Math.abs(after[2]!.x - before[2]!.x) + Math.abs(after[2]!.y - before[2]!.y)).toBeLessThan(1);
  await expect(marked).toHaveCount(2);
  // After the drop the group sits above the card that stayed behind.
  expect(await slotZ(fieldCards.nth(0))).toBeGreaterThan(await slotZ(fieldCards.nth(2)));
  expect(await slotZ(fieldCards.nth(1))).toBeGreaterThan(await slotZ(fieldCards.nth(2)));

  // One undo puts both back.
  await page.keyboard.press("z");
  const undone = [await centre(fieldCards.nth(0)), await centre(fieldCards.nth(1))];
  expect(Math.abs(undone[0]!.x - before[0]!.x) + Math.abs(undone[0]!.y - before[0]!.y)).toBeLessThan(2);
  expect(Math.abs(undone[1]!.x - before[1]!.x) + Math.abs(undone[1]!.y - before[1]!.y)).toBeLessThan(2);
});

test("Build Playtest multi-selects hand cards, drops a battlefield group, stacks cards and uses the library menu", async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== "chromium-desktop", "Pointer drags run on the desktop project.");
  const island = {
    name: "Island",
    oracleId: "50000000-0000-4000-8000-000000000001",
    printingId: "50000000-0000-4000-8000-000000000003",
  };
  const { deckId } = await seedDeckEntries(page, `Select ${randomUUID()}`, [
    { ...island, board: "mainboard", quantity: 20 },
  ]);
  await page.goto(`/#decks/${deckId}`);
  await page.getByRole("button", { name: "Playtest", exact: true }).click();
  const playtest = page.getByRole("dialog", { name: "Playtest", exact: true });
  await playtest.getByRole("button", { name: "Keep Hand" }).click();
  const hand = playtest.getByRole("region", { name: "Hand", exact: true });
  const battlefield = playtest.getByRole("region", { name: "Battlefield", exact: true });
  const graveyard = playtest.getByRole("region", { name: "Graveyard", exact: true });
  const library = playtest.getByRole("region", { name: "Library", exact: true });
  const handCards = hand.getByRole("button", { name: "Island", exact: true });
  const fieldCards = battlefield.locator("[data-playtest-card]");
  const viewport = page.viewportSize()!;
  await page.evaluate(() => Promise.all(document.getAnimations().map((animation) => animation.finished)));
  const centre = async (card: Locator) => {
    const box = (await card.boundingBox())!;
    return { x: box.x + box.width / 2, y: box.y + box.height / 2, box };
  };
  const slotZ = (card: Locator) => card.evaluate((el) => Number(getComputedStyle(el.parentElement!).zIndex));

  // Shift-click selects two hand cards; dragging one carries both to the table side by side.
  await handCards.nth(1).click({ modifiers: ["Shift"], position: { x: 8, y: 40 } });
  await handCards.nth(2).click({ modifiers: ["Shift"], position: { x: 8, y: 40 } });
  await expect(hand.locator('[data-marked="true"]')).toHaveCount(2);
  const selectedHand = hand.locator('[data-marked="true"]').first();
  const handGrab = (await selectedHand.boundingBox())!;
  await page.mouse.move(handGrab.x + handGrab.width * 0.12, handGrab.y + handGrab.height * 0.25);
  await page.waitForTimeout(300);
  await page.mouse.down();
  await page.mouse.move(viewport.width * 0.5, viewport.height * 0.34, { steps: 10 });
  await page.mouse.up();
  await expect(fieldCards).toHaveCount(2);
  await expect(hand.getByRole("heading")).toHaveText("Hand (5)");
  const [leftBox, rightBox] = await Promise.all([centre(fieldCards.nth(0)), centre(fieldCards.nth(1))]);
  expect(Math.abs(rightBox.x - leftBox.x)).toBeGreaterThan(leftBox.box.width * 0.9);
  expect(Math.abs(rightBox.x - leftBox.x)).toBeLessThan(leftBox.box.width * 1.1);

  // Marquee both battlefield cards, drag one onto the graveyard: both go, one undo brings both back.
  const left = await centre(fieldCards.nth(0));
  const right = await centre(fieldCards.nth(1));
  await page.mouse.move(Math.min(left.box.x, right.box.x) - 25, Math.min(left.box.y, right.box.y) - 25);
  await page.mouse.down();
  await page.mouse.move(
    Math.max(left.box.x + left.box.width, right.box.x + right.box.width) + 25,
    Math.max(left.box.y + left.box.height, right.box.y + right.box.height) + 25,
    { steps: 8 },
  );
  await page.mouse.up();
  await expect(battlefield.locator('[data-marked="true"]')).toHaveCount(2);
  const graveBox = (await graveyard.boundingBox())!;
  const dragFrom = await centre(fieldCards.nth(0));
  await page.mouse.move(dragFrom.x, dragFrom.y);
  await page.mouse.down();
  await page.mouse.move(graveBox.x + graveBox.width / 2, graveBox.y + graveBox.height * 0.65, { steps: 10 });
  await page.mouse.up();
  await expect(fieldCards).toHaveCount(0);
  await page.keyboard.press("z");
  await expect(fieldCards).toHaveCount(2);

  // Drag one land onto the other: the stack target rings, the drop stacks it higher and behind;
  // moving the host moves both by the same amount.
  const host = fieldCards.nth(1);
  const draggedCard = fieldCards.nth(0);
  const hostId = await host.getAttribute("data-playtest-card");
  const draggedId = await draggedCard.getAttribute("data-playtest-card");
  const hostStart = await centre(host);
  const draggedStart = await centre(draggedCard);
  await page.mouse.move(draggedStart.x, draggedStart.y);
  await page.mouse.down();
  await page.mouse.move(hostStart.x, hostStart.y, { steps: 10 });
  await expect(host).toHaveAttribute("data-stack-target", "true");
  await expect(playtest.locator(".playtest-stack-hint")).toContainText("Stack behind");
  await page.mouse.up();
  await expect(fieldCards).toHaveCount(2);
  const hostCard = battlefield.locator(`[data-playtest-card="${hostId}"]`);
  const attachedCard = battlefield.locator(`[data-playtest-card="${draggedId}"]`);
  await expect(attachedCard).toHaveAttribute("aria-label", /stacked behind Island/);
  const hostPosition = (await hostCard.boundingBox())!;
  const attachedPosition = (await attachedCard.boundingBox())!;
  expect(attachedPosition.y).toBeLessThan(hostPosition.y - 5);
  expect(await slotZ(attachedCard)).toBeLessThan(await slotZ(hostCard));
  const beforeHost = await centre(hostCard);
  const beforeAttached = await centre(attachedCard);
  await page.mouse.move(beforeHost.x, beforeHost.y);
  await page.mouse.down();
  await page.mouse.move(beforeHost.x + 120, beforeHost.y + 90, { steps: 10 });
  expect(await slotZ(attachedCard)).toBeLessThan(await slotZ(hostCard));
  await page.mouse.up();
  const afterHost = await centre(hostCard);
  const afterAttached = await centre(attachedCard);
  const hostDelta = { x: afterHost.x - beforeHost.x, y: afterHost.y - beforeHost.y };
  const attachedDelta = { x: afterAttached.x - beforeAttached.x, y: afterAttached.y - beforeAttached.y };
  expect(Math.abs(hostDelta.x)).toBeGreaterThan(30);
  expect(Math.abs(attachedDelta.x - hostDelta.x)).toBeLessThan(2);
  expect(Math.abs(attachedDelta.y - hostDelta.y)).toBeLessThan(2);

  // The library menu opens on right-click, passes axe, and its search view moves a card to hand.
  await library.click({ button: "right" });
  const libraryMenu = page.getByRole("menu", { name: "Library actions" });
  await expect(libraryMenu).toBeVisible();
  await expect(libraryMenu.getByRole("menuitem")).toHaveCount(8);
  const bottomItem = libraryMenu.getByRole("menuitem", { name: "Look at the bottom cards…", exact: true });
  await expect(bottomItem).toHaveAttribute("aria-keyshortcuts", "Shift+P");
  await page.evaluate(() => Promise.all(document.getAnimations().map((animation) => animation.finished)));
  expect((await new AxeBuilder({ page }).include("#build-playtest").analyze()).violations).toEqual([]);
  // Look at the bottom two cards: moving one to hand removes it from the view without refilling.
  await bottomItem.click();
  const bottomCount = page.getByRole("dialog", { name: "Look at the bottom cards", exact: true });
  await expect(bottomCount).toBeVisible();
  await bottomCount.getByRole("spinbutton").fill("2");
  await bottomCount.getByRole("button", { name: "Look", exact: true }).click();
  const bottomView = page.getByRole("dialog", { name: "Bottom 2 cards", exact: true });
  await expect(bottomView).toBeVisible();
  const bottomCards = bottomView.locator("[data-playtest-library-card]");
  await expect(bottomCards).toHaveCount(2);
  await page.evaluate(() => Promise.all(document.getAnimations().map((animation) => animation.finished)));
  expect((await new AxeBuilder({ page }).include("#build-playtest").analyze()).violations).toEqual([]);
  await bottomCards.first().click();
  await page
    .getByRole("menu", { name: "Island actions" })
    .getByRole("menuitem", { name: "Move to hand", exact: true })
    .click();
  await expect(hand.getByRole("heading")).toHaveText("Hand (6)");
  await expect(bottomCards).toHaveCount(1);
  await bottomView.getByRole("button", { name: "Close", exact: true }).click();
  await expect(bottomView).toHaveCount(0);
  await expect(library.locator("[data-playtest-card]").first()).toBeFocused();
  await page.keyboard.press("Shift+P");
  await expect(bottomCount).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(bottomCount).toHaveCount(0);
  await expect(library.locator("[data-playtest-card]").first()).toBeFocused();
  await library.click({ button: "right" });
  await expect(libraryMenu).toBeVisible();
  await libraryMenu.getByRole("menuitem", { name: "Search library", exact: true }).click();
  const libraryView = page.getByRole("dialog", { name: /^Library \(\d+\)$/ });
  await expect(libraryView).toBeVisible();
  await expect(libraryView.locator("[data-playtest-library-card]").first()).toBeVisible();
  await page.evaluate(() => Promise.all(document.getAnimations().map((animation) => animation.finished)));
  expect((await new AxeBuilder({ page }).include("#build-playtest").analyze()).violations).toEqual([]);
  await libraryView.locator("[data-playtest-library-card]").first().click();
  const cardMenu = page.getByRole("menu", { name: "Island actions" });
  await expect(cardMenu).toBeVisible();
  await cardMenu.getByRole("menuitem", { name: "Move to hand", exact: true }).click();
  await expect(hand.getByRole("heading")).toHaveText("Hand (7)");
  await expect(libraryView).toBeVisible();
  await expect(libraryView.locator("[data-playtest-library-card]")).toHaveCount(11);
});

test("Build Playtest creates and removes tokens, copies a card and passes axe with tokens", async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== "chromium-desktop", "Pointer drags and hover run on the desktop project.");
  const island = {
    name: "Island",
    oracleId: "50000000-0000-4000-8000-000000000001",
    printingId: "50000000-0000-4000-8000-000000000003",
  };
  const { deckId } = await seedDeckEntries(page, `Tokens ${randomUUID()}`, [
    { ...island, board: "mainboard", quantity: 12 },
  ]);
  await page.goto(`/#decks/${deckId}`);
  await page.getByRole("button", { name: "Playtest", exact: true }).click();
  const playtest = page.getByRole("dialog", { name: "Playtest", exact: true });
  await playtest.getByRole("button", { name: "Keep Hand" }).click();
  const battlefield = playtest.getByRole("region", { name: "Battlefield", exact: true });
  const graveyard = playtest.getByRole("region", { name: "Graveyard", exact: true });
  const hand = playtest.getByRole("region", { name: "Hand", exact: true });
  await page.evaluate(() => Promise.all(document.getAnimations().map((animation) => animation.finished)));

  // The bare table menu opens the Create token dialog; it passes axe while open.
  await playtest.locator(".playtest-board").click({ button: "right", position: { x: 420, y: 260 } });
  const tableMenu = page.getByRole("menu", { name: "Table actions" });
  await expect(tableMenu).toBeVisible();
  await tableMenu.getByRole("menuitem", { name: "Create token…", exact: true }).click();
  const tokenDialog = page.getByRole("dialog", { name: "Create token", exact: true });
  await expect(tokenDialog).toBeVisible();
  await page.evaluate(() => Promise.all(document.getAnimations().map((animation) => animation.finished)));
  expect((await new AxeBuilder({ page }).include("#build-playtest").analyze()).violations).toEqual([]);

  // A custom white 1/1 Soldier token is a text-face token on the table and passes axe.
  await tokenDialog.getByRole("textbox", { name: "Name", exact: true }).fill("Soldier");
  await tokenDialog.getByRole("textbox", { name: "Power", exact: true }).fill("1");
  await tokenDialog.getByRole("textbox", { name: "Toughness", exact: true }).fill("1");
  await tokenDialog.getByRole("combobox", { name: "Color", exact: true }).selectOption({ label: "White" });
  await tokenDialog.getByRole("button", { name: "Create token", exact: true }).click();
  await expect(tokenDialog).toHaveCount(0);
  const token = battlefield.getByRole("button", { name: "Soldier, token", exact: true });
  await expect(token).toBeVisible();
  await expect(token).toBeFocused();
  await expect(token.locator(".playtest-token-face")).toBeVisible();
  await page.evaluate(() => Promise.all(document.getAnimations().map((animation) => animation.finished)));
  expect((await new AxeBuilder({ page }).include("#build-playtest").analyze()).violations).toEqual([]);

  // Tap it, add a +1/+1 counter, then drag it onto the graveyard: it ceases and the graveyard stays empty.
  await token.press("t");
  const tappedToken = battlefield.getByRole("button", { name: "Soldier, token, tapped", exact: true });
  await expect(tappedToken).toBeVisible();
  await tappedToken.click({ button: "right" });
  const tokenMenu = page.getByRole("menu", { name: "Soldier actions" });
  await tokenMenu.getByRole("menuitem", { name: "Add +1/+1 counter", exact: true }).click();
  await expect(tappedToken.getByText("1 × +1/+1")).toBeVisible();
  const graveHeading = graveyard.getByRole("heading");
  await expect(graveHeading).toHaveText("Graveyard (0)");
  const tokenBox = (await tappedToken.boundingBox())!;
  const graveBox = (await graveyard.boundingBox())!;
  await page.mouse.move(tokenBox.x + tokenBox.width / 2, tokenBox.y + tokenBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(graveBox.x + graveBox.width / 2, graveBox.y + graveBox.height * 0.65, { steps: 10 });
  await page.mouse.up();
  await expect(battlefield.getByRole("button", { name: "Soldier, token" })).toHaveCount(0);
  await expect(tappedToken).toHaveCount(0);
  await expect(graveHeading).toHaveText("Graveyard (0)");
  await expect(playtest.locator(".playtest-notice")).toHaveText("Token removed.");

  // Copy a battlefield card: the copy shows the deck card's picture with a Token tag.
  await hand.getByRole("button", { name: "Island", exact: true }).last().press("Enter");
  const land = battlefield.getByRole("button", { name: "Island", exact: true });
  await expect(land).toBeFocused();
  await page.keyboard.press("x");
  const copy = battlefield.getByRole("button", { name: "Island, token", exact: true });
  await expect(copy).toBeVisible();
  await expect(copy.locator(".playtest-token-tag")).toBeVisible();
  await expect(copy.locator(".playtest-token-tag")).toHaveText("Token");
  await expect(copy.locator(".playtest-token-tag")).toHaveCSS("font-size", /px/);
});

test("Build Playtest filters inspected library cards with keyboard and accessible empty feedback @mobile", async ({
  page,
}) => {
  if (page.viewportSize()!.width >= 1024) await page.setViewportSize({ width: 1280, height: 620 });
  const entryIds: string[] = [randomUUID(), randomUUID(), randomUUID()];
  const authoredCards = [
    { type: "Artifact Creature — Golem", manaValue: 0 },
    { type: "Instant", manaValue: 7 },
    { type: "Land", manaValue: null },
  ] as const;
  const { deckId } = await seedDeckEntries(page, `Library filters ${randomUUID()}`, [
    {
      entryId: entryIds[0]!,
      name: "Fixture Art 01",
      board: "mainboard",
      quantity: 8,
      oracleId: "40000000-0000-4000-8000-000000000001",
      printingId: "30000000-0000-4000-8000-000000000001",
    },
    {
      entryId: entryIds[1]!,
      name: "Fixture Art 02",
      board: "mainboard",
      quantity: 8,
      oracleId: "40000000-0000-4000-8000-000000000002",
      printingId: "30000000-0000-4000-8000-000000000002",
    },
    {
      entryId: entryIds[2]!,
      name: "Fixture Art 03",
      board: "mainboard",
      quantity: 8,
      oracleId: "40000000-0000-4000-8000-000000000003",
      printingId: "30000000-0000-4000-8000-000000000003",
    },
  ]);
  const authored = new Map<string, (typeof authoredCards)[number]>(
    entryIds.map((entryId, index) => [entryId, authoredCards[index]!] as const),
  );
  await page.route("**/api/decks/*/versions/*/facts", async (route) => {
    const response = await route.fetch();
    const body: DeckEntryCatalogFactsResponse = await response.json();
    body.facts = body.facts.map((fact) => {
      const card = authored.get(fact.entryId);
      if (!card) return fact;
      return {
        ...fact,
        type: { state: "known" as const, value: card.type },
        manaValue:
          card.manaValue === null
            ? { state: "unknown" as const, reason: "not-provided" as const }
            : { state: "known" as const, value: card.manaValue },
      };
    });
    await route.fulfill({ response, json: body });
  });
  await page.goto(`/#decks/${deckId}`);
  await page.getByRole("button", { name: "Playtest", exact: true }).click();
  const playtest = page.getByRole("dialog", { name: "Playtest", exact: true });
  await playtest.getByRole("button", { name: "Keep Hand", exact: true }).click();
  const library = playtest.getByRole("region", { name: "Library", exact: true });
  await page.evaluate(() => Promise.all(document.getAnimations().map((animation) => animation.finished)));

  // V opens the library view from the keyboard; untouched cards are all shown and counted.
  await library.locator("[data-playtest-card]").first().focus();
  await page.keyboard.press("v");
  const libraryView = page.getByRole("dialog", { name: /^Library \(\d+\)$/ });
  await expect(libraryView).toBeVisible();
  await expect(libraryView.getByRole("heading")).toHaveText("Library (17)");
  const libraryCards = libraryView.locator("[data-playtest-library-card]");
  await expect(libraryCards).toHaveCount(17);
  await expect(libraryView.getByText("Showing 17 of 17 cards", { exact: true })).toBeVisible();
  const countOf = (name: string) => libraryView.getByRole("button", { name, exact: true }).count();
  const count01 = await countOf("Fixture Art 01");
  const count02 = await countOf("Fixture Art 02");
  const count03 = await countOf("Fixture Art 03");
  expect(count01 * count02 * count03).toBeGreaterThan(0);
  expect(count01 + count02 + count03).toBe(17);
  const initialIds = await libraryCards.evaluateAll((els) =>
    els.map((el) => (el as HTMLElement).dataset.playtestLibraryCard),
  );
  const typeSelect = libraryView.getByRole("combobox", { name: "Card type", exact: true });
  const manaSelect = libraryView.getByRole("combobox", { name: "Mana value", exact: true });
  const nameInput = libraryView.getByLabel("Filter by name", { exact: true });
  const clear = libraryView.getByRole("button", { name: "Clear filters", exact: true });
  await expect(clear).toBeDisabled();
  await expect(nameInput).toBeFocused();
  expect(await libraryView.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  expect(await libraryView.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(1);

  const boxes = await libraryCards.evaluateAll((cards) => cards.map((card) => card.getBoundingClientRect().toJSON()));
  const nextRow = boxes.find((box) => box.top > boxes[0]!.top);
  expect(nextRow?.top).toBeGreaterThanOrEqual(boxes[0]!.bottom);

  // Both Artifact and Creature match Artifact Creature; 7+ matches Fixture Art 02.
  await typeSelect.selectOption({ label: "Artifact" });
  await expect(libraryCards).toHaveCount(count01);
  await expect(libraryView.getByText(`Showing ${count01} of 17 cards`, { exact: true })).toBeVisible();
  await typeSelect.selectOption({ label: "Creature" });
  await expect(libraryCards).toHaveCount(count01);
  await typeSelect.selectOption({ label: "Instant" });
  await manaSelect.selectOption({ label: "7+" });
  await expect(libraryCards).toHaveCount(count02);

  // Land + 0 has no match (the Land's mana value is unknown); the empty state is announced.
  await typeSelect.selectOption({ label: "Land" });
  await expect(libraryCards).toHaveCount(0);
  await expect(libraryView.getByText("Showing 0 of 17 cards", { exact: true })).toBeVisible();
  await expect(libraryView.getByRole("status")).toHaveText("No card matches.");
  await manaSelect.selectOption({ label: "0" });
  await expect(libraryView.getByRole("status")).toHaveText("No card matches.");
  // The unknown mana value is still listed when no mana filter is active.
  await manaSelect.selectOption({ label: "Any mana value" });
  await expect(libraryCards).toHaveCount(count03);
  await expect(libraryView.getByRole("button", { name: "Fixture Art 03", exact: true })).toHaveCount(count03);

  // Combining name with type empties the view; Clear filters restores order and resets every control by keyboard.
  await nameInput.fill("02");
  await typeSelect.selectOption({ label: "Artifact" });
  await expect(libraryView.getByRole("status")).toHaveText("No card matches.");
  await expect(clear).toBeEnabled();
  await clear.focus();
  await page.keyboard.press("Enter");
  await expect(libraryCards).toHaveCount(17);
  await expect(libraryView.getByRole("status")).toHaveCount(0);
  await expect(nameInput).toBeFocused();
  await expect(nameInput).toHaveValue("");
  await expect(typeSelect).toHaveValue("");
  await expect(manaSelect).toHaveValue("");
  expect(
    await libraryCards.evaluateAll((els) => els.map((el) => (el as HTMLElement).dataset.playtestLibraryCard)),
  ).toEqual(initialIds);
  await page.evaluate(() => Promise.all(document.getAnimations().map((animation) => animation.finished)));
  expect((await new AxeBuilder({ page }).include("#build-playtest").analyze()).violations).toEqual([]);

  // Escape returns focus to the library; Shift+P opens the bottom view, where filters count only the inspected cards.
  await page.keyboard.press("Escape");
  await expect(libraryView).toHaveCount(0);
  await expect(library.locator("[data-playtest-card]").first()).toBeFocused();
  await page.keyboard.press("Shift+P");
  const bottomCount = page.getByRole("dialog", { name: "Look at the bottom cards", exact: true });
  await bottomCount.getByRole("spinbutton").fill("4");
  await bottomCount.getByRole("button", { name: "Look", exact: true }).click();
  const bottomView = page.getByRole("dialog", { name: "Bottom 4 cards", exact: true });
  await expect(bottomView.getByText("Showing 4 of 4 cards", { exact: true })).toBeVisible();
  const bottomCards = bottomView.locator("[data-playtest-library-card]");
  await expect(bottomCards).toHaveCount(4);
  const firstBottomName = (await bottomCards.first().getAttribute("aria-label"))!;
  const typeForName: Record<string, string> = {
    "Fixture Art 01": "Artifact",
    "Fixture Art 02": "Instant",
    "Fixture Art 03": "Land",
  };
  await bottomView
    .getByRole("combobox", { name: "Card type", exact: true })
    .selectOption({ label: typeForName[firstBottomName]! });
  const matchingBottom = await bottomView.getByRole("button", { name: firstBottomName, exact: true }).count();
  expect(matchingBottom).toBeGreaterThan(0);
  await expect(bottomView.getByText(`Showing ${matchingBottom} of 4 cards`, { exact: true })).toBeVisible();
  await page.evaluate(() => Promise.all(document.getAnimations().map((animation) => animation.finished)));
  expect((await new AxeBuilder({ page }).include("#build-playtest").analyze()).violations).toEqual([]);
  await page.keyboard.press("Escape");
});
