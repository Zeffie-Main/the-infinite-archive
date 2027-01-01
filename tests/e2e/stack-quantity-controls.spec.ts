import { expect, type Page, test } from "@playwright/test";
import { seedDeck, seedDeckEntries } from "./build-seed.js";
import { saveBuildDraft } from "./deck-actions-helpers.js";

async function savedVersion(page: Page, deckId: string) {
  return (await (await page.request.get(`/api/decks/${deckId}`)).json()).document.version as {
    revision: number;
    entries: { name: string; quantity: number }[];
  };
}

const quantity = async (page: Page, deckId: string, name: string) =>
  (await savedVersion(page, deckId)).entries.find((entry) => entry.name === name)?.quantity;

/** The two boxes and the card's full face, for every card of the first stack. */
async function stackBoxes(page: Page) {
  return page
    .locator(".build-boards--stacks .card-stack")
    .first()
    .evaluate((stack) =>
      [...stack.querySelectorAll(".card-stack-item")].map((item) => {
        const face = item.querySelector(".card-stack-face")!.getBoundingClientRect();
        const add = item.querySelector<HTMLElement>('[aria-label^="Add one "]')!.getBoundingClientRect();
        const remove = item.querySelector<HTMLElement>('[aria-label^="Remove one "]')!.getBoundingClientRect();
        return {
          face: { x: face.x, y: face.y, width: face.width, height: face.height },
          add: { x: add.x, y: add.y, width: add.width, height: add.height },
          remove: { x: remove.x, y: remove.y, width: remove.width, height: remove.height },
        };
      }),
    );
}

function expectAlignedBoxes(boxes: Awaited<ReturnType<typeof stackBoxes>>, label: string) {
  expect(boxes.length).toBeGreaterThan(1);
  for (const { face, add, remove } of boxes) {
    expect(add.width, `${label}: add width`).toBe(remove.width);
    expect(add.height, `${label}: add height`).toBe(remove.height);
    expect(add.width, `${label}: 30% wider`).toBeCloseTo(33.8, 1);
    expect(add.height, `${label}: 30% taller`).toBeCloseTo(33.8, 1);
    expect(add.x, `${label}: add x`).toBeCloseTo(boxes[0]!.add.x, 1);
    expect(remove.x, `${label}: remove x`).toBeCloseTo(boxes[0]!.remove.x, 1);
    // One vertical column, − directly under +, flush with the card's right edge.
    expect(add.x, `${label}: same column`).toBeCloseTo(remove.x, 1);
    const gap = remove.y - (add.y + add.height);
    expect(gap, `${label}: pair gap`).toBeGreaterThanOrEqual(-0.5);
    expect(gap, `${label}: pair gap`).toBeLessThanOrEqual(2.5);
    expect(face.x + face.width - (remove.x + remove.width), `${label}: flush right`).toBeLessThanOrEqual(1);
    // The pair is centred on the middle of the art box (about a third down the card's full face), not on the visible title strip.
    const pairCenter = (add.y + remove.y + remove.height) / 2;
    expect(Math.abs(pairCenter - (face.y + face.height * 0.334)), `${label}: art centre`).toBeLessThanOrEqual(2);
  }
}

test("saved-deck Stacks: +, - and - at one copy save through the deck's edit path @mobile", async ({
  page,
}, testInfo) => {
  const mobile = testInfo.project.name === "chromium-mobile";
  await page.setViewportSize(mobile ? { width: 390, height: 844 } : { width: 1280, height: 800 });
  const { deckId } = await seedDeck(page, `Stack quantity ${testInfo.project.name}`, 2);
  await page.goto(`/#decks/${deckId}`);
  await page.getByRole("button", { name: "Stacks", exact: true }).click();
  const mainboard = page.getByRole("region", { name: "Mainboard", exact: true });
  const firstCard = mainboard.getByRole("button", { name: "View Fixture Art 01 card details, quantity 2" });
  const firstAdd = mainboard.getByRole("button", { name: "Add one Fixture Art 01" });
  await expect(firstAdd).toBeVisible();
  expectAlignedBoxes(await stackBoxes(page), `${testInfo.project.name} saved deck`);

  // The pair shares the flip button's class and fades in on hover.
  const { className, backgroundColor, borderTopWidth, borderTopColor, color, fontSize, opacity } =
    await firstAdd.evaluate((button) => {
      const style = getComputedStyle(button);
      return {
        className: button.className,
        backgroundColor: style.backgroundColor,
        borderTopWidth: style.borderTopWidth,
        borderTopColor: style.borderTopColor,
        color: style.color,
        fontSize: style.fontSize,
        opacity: style.opacity,
      };
    });
  expect(className, "shared flip styling").toContain("card-flip-button");
  expect(backgroundColor, "opaque dark fill").toBe("rgb(21, 21, 21)");
  expect(borderTopWidth, "flip border").toBe("1px");
  expect(borderTopColor, "solid light border").toBe("rgb(230, 230, 230)");
  expect(color, "solid white symbol").toBe("rgb(255, 255, 255)");
  expect(fontSize, "30% larger symbol").toBe("19.5px");
  const touch = await page.evaluate(() => matchMedia("(hover: none)").matches);
  expect(opacity, "see-through at rest").toBe(touch ? "0.7" : "0.3");

  // The covered card raises on its strip; its pair is then revealed and stays raised as the pointer moves onto it.
  const firstItem = firstCard.locator("xpath=ancestor::li");
  await firstCard.hover();
  await expect(firstItem).toHaveAttribute("data-open", "true");
  // The next card slides down over 0.3s after a 0.2s delay; wait for the pair to be exposed before pointing at it.
  await page.waitForTimeout(600);
  await firstAdd.hover();
  await expect(firstItem).toHaveAttribute("data-open", "true");
  await expect.poll(() => firstAdd.evaluate((button) => getComputedStyle(button).opacity), "solid on hover").toBe("1");
  await firstAdd.click({ button: "right" });
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(firstItem).toHaveAttribute("data-open", "true");
  await page.mouse.move(0, 0);

  // + adds one copy and saves it. The pair's own card controls the last card while the first is covered.
  await mainboard.getByRole("button", { name: "Add one Fixture Art 02" }).click();
  await expect.poll(() => quantity(page, deckId, "Fixture Art 02")).toBe(2);
  await expect(mainboard.getByRole("button", { name: "View Fixture Art 02 card details, quantity 2" })).toBeVisible();
  await expect(page.getByRole("menu")).toHaveCount(0);

  // - subtracts one copy.
  await mainboard.getByRole("button", { name: "Remove one Fixture Art 02" }).click();
  await expect.poll(() => quantity(page, deckId, "Fixture Art 02")).toBe(1);

  // - at one copy removes the entry entirely.
  await mainboard.getByRole("button", { name: "Remove one Fixture Art 02" }).click();
  await expect.poll(async () => (await savedVersion(page, deckId)).entries.length).toBe(1);
  await expect(mainboard.getByRole("button", { name: "View Fixture Art 02 card details" })).toHaveCount(0);
  await expect(mainboard.getByRole("button", { name: "View Fixture Art 01 card details, quantity 2" })).toBeVisible();
});

test("saved-deck Stacks: a failed save keeps the error and restores the displayed quantity @mobile", async ({
  page,
}, testInfo) => {
  const mobile = testInfo.project.name === "chromium-mobile";
  await page.setViewportSize(mobile ? { width: 390, height: 844 } : { width: 1280, height: 800 });
  const { deckId } = await seedDeck(page, `Stack quantity failure ${testInfo.project.name}`, 1);
  await page.goto(`/#decks/${deckId}`);
  await page.getByRole("button", { name: "Stacks", exact: true }).click();
  const mainboard = page.getByRole("region", { name: "Mainboard", exact: true });
  await expect(mainboard.getByRole("button", { name: "Add one Fixture Art 01" })).toBeVisible();
  await page.waitForLoadState("networkidle");

  await page.route(/\/api\/decks\/[^/]+\/versions$/, (route) =>
    route.request().method() === "POST"
      ? route.fulfill({ status: 500, json: { error: "Fixture save failure" } })
      : route.continue(),
  );
  await mainboard.getByRole("button", { name: "Add one Fixture Art 01" }).click();
  const failure = page.locator(".deck-save-failure");
  await expect(failure).toContainText("Fixture save failure");
  await expect(failure).toContainText("Your edits are still here.");
  // The saved revision is untouched; the kept draft shows the pending count.
  expect(await quantity(page, deckId, "Fixture Art 01")).toBe(2);
  await expect(mainboard.getByRole("button", { name: "View Fixture Art 01 card details, quantity 3" })).toBeVisible();
  // Discarding restores the displayed quantity from the saved revision.
  await failure.getByRole("button", { name: "Discard" }).click();
  await expect(failure).toHaveCount(0);
  await expect(mainboard.getByRole("button", { name: "View Fixture Art 01 card details, quantity 2" })).toBeVisible();
});

test("Build Stacks: fallback names stay clear of the quantity badge (#1665)", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const oracleId = (index: number) => `40000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
  const printingId = (index: number) => `30000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
  const { deckId } = await seedDeckEntries(page, `Fallback badge clearance ${testInfo.project.name}`, [
    { name: "Fixture Art 01", quantity: 1, board: "mainboard", oracleId: oracleId(1), printingId: printingId(1) },
    { name: "Fixture Art 02", quantity: 3, board: "mainboard", oracleId: oracleId(2), printingId: printingId(2) },
    { name: "Fixture Art 03", quantity: 100, board: "mainboard", oracleId: oracleId(3), printingId: printingId(3) },
  ]);
  await page.route("**/api/images/**", (route) => route.abort());
  await page.goto(`/#decks/${deckId}`);
  await page.getByRole("button", { name: "Build mode", exact: true }).click();
  await page.getByRole("combobox", { name: "View", exact: true }).selectOption("stacks");
  const mainboard = page.getByRole("region", { name: "Mainboard", exact: true });

  for (const [name, count] of [
    ["Fixture Art 02", 3],
    ["Fixture Art 03", 100],
  ] as const) {
    const card = mainboard.getByRole("button", {
      name: `View ${name} card details, quantity ${count}`,
      exact: true,
    });
    await expect(card.locator(".card-stack-placeholder")).toBeVisible({ timeout: 20_000 });
    const { badgeRight, textLeft, paddingInlineStart } = await card.evaluate((button) => {
      const badge = button.querySelector(".card-stack-quantity")!.getBoundingClientRect();
      const placeholder = button.querySelector(".card-stack-placeholder")!;
      const text = placeholder.firstChild!;
      const range = document.createRange();
      range.setStart(text, 0);
      range.setEnd(text, text.textContent!.length);
      return {
        badgeRight: badge.right,
        textLeft: range.getBoundingClientRect().left,
        paddingInlineStart: getComputedStyle(placeholder).paddingInlineStart,
      };
    });
    expect(badgeRight, `${name}: badge right of fallback text`).toBeLessThan(textLeft);
    expect(paddingInlineStart, `${name}: fallback text clears the badge`).toBe("46px");
  }

  const control = mainboard.getByRole("button", {
    name: "View Fixture Art 01 card details, quantity 1",
    exact: true,
  });
  await expect(control.locator(".card-stack-placeholder")).toBeVisible({ timeout: 20_000 });
  await expect(control.locator(".card-stack-quantity")).toHaveCount(0);
  expect(
    await control.locator(".card-stack-placeholder").evaluate((placeholder) => {
      return getComputedStyle(placeholder).paddingInlineStart;
    }),
  ).toBe("12px");
});

test("Build Stacks: + and - change the draft and Save writes one revision @mobile", async ({ page }, testInfo) => {
  const mobile = testInfo.project.name === "chromium-mobile";
  await page.setViewportSize(mobile ? { width: 390, height: 844 } : { width: 1280, height: 800 });
  const { deckId } = await seedDeck(page, `Build stack quantity ${testInfo.project.name}`, 2);
  await page.goto(`/#decks/${deckId}`);
  await page.getByRole("button", { name: "Build mode", exact: true }).click();
  await page.getByRole("combobox", { name: "View", exact: true }).selectOption("stacks");
  const mainboard = page.getByRole("region", { name: "Mainboard", exact: true });
  const add = mainboard.getByRole("button", { name: "Add one Fixture Art 02" });
  await expect(add).toBeVisible();
  expectAlignedBoxes(await stackBoxes(page), `${testInfo.project.name} build`);

  await add.click();
  await expect(mainboard.getByRole("button", { name: "View Fixture Art 02 card details, quantity 2" })).toBeVisible();
  await expect(page.getByRole("menu")).toHaveCount(0);
  await mainboard.getByRole("button", { name: "Remove one Fixture Art 02" }).click();
  await expect(mainboard.getByRole("button", { name: "View Fixture Art 02 card details" })).toHaveCount(1);

  // Build's second - at one copy removes the entry from the draft, and Save commits both changes.
  await mainboard.getByRole("button", { name: "Remove one Fixture Art 02" }).click();
  await expect(mainboard.getByRole("button", { name: "View Fixture Art 02 card details" })).toHaveCount(0);
  await mainboard.getByRole("button", { name: "Add one Fixture Art 01" }).click();
  await expect(mainboard.getByRole("button", { name: "View Fixture Art 01 card details, quantity 3" })).toBeVisible();
  await saveBuildDraft(page);
  await expect
    .poll(async () => (await savedVersion(page, deckId)).entries.map((entry) => entry.name))
    .toEqual(["Fixture Art 01"]);
  expect(await quantity(page, deckId, "Fixture Art 01")).toBe(3);
});
