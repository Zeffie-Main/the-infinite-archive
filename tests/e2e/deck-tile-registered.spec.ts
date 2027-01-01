import { expect, test } from "@playwright/test";

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

test("Decks tiles keep the full title and put the Collection icon under the three dots", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "chromium-desktop", "The tile is checked at both widths in the desktop run.");
  const health = await (await page.request.get("/api/health")).json();
  const headers = { Origin: "http://127.0.0.1:4311", "x-mtg-tool-write-token": health.writeToken };
  const prefix = `tile-registration-${Date.now().toString(36)}`;
  const registeredTitle = `${prefix} registered deck with a long name that truncates at narrow widths`;
  const plainTitle = `${prefix} unregistered deck`;
  const created: Array<{ deckId: string; versionId: string }> = [];
  for (const title of [registeredTitle, plainTitle]) {
    const response = await page.request.post("/api/decks", { headers, data: { title } });
    expect(response.ok(), await response.text()).toBe(true);
    const document = (await response.json()).document;
    created.push({ deckId: document.deckId, versionId: document.version.versionId });
  }

  try {
    // Authored presentation of the read-only registration field; the API and data
    // tests prove the real ledger-derived value.
    await page.route("**/api/decks", async (route) => {
      const response = await route.fetch();
      const body = await response.json();
      for (const deck of body.decks) if (deck.title === registeredTitle) deck.registered = true;
      await route.fulfill({ response, json: body });
    });

    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto("/#decks");
    await expect(page.locator(".deck-library")).toBeVisible();
    await page.getByRole("searchbox", { name: "Search", exact: true }).fill(prefix);
    await expect(page.locator(".deck-tile")).toHaveCount(2);

    const registeredTile = page.getByRole("button", {
      name: new RegExp(`^${escapeRegExp(registeredTitle)} Commander deck Commander not set$`),
    });
    const plainTile = page.getByRole("button", {
      name: new RegExp(`^${escapeRegExp(plainTitle)} Commander deck Commander not set$`),
    });
    const registeredWrap = page.locator(".deck-tile-wrap").filter({ has: registeredTile });
    const plainWrap = page.locator(".deck-tile-wrap").filter({ has: plainTile });
    await expect(registeredTile).toBeVisible();
    await expect(plainTile).toBeVisible();
    await expect(registeredWrap.locator('[role="img"][aria-label="Registered in the collection"]')).toHaveCount(1);
    await expect(plainWrap.locator('[aria-label="Registered in the collection"]')).toHaveCount(0);
    await registeredTile.scrollIntoViewIfNeeded();
    await page.screenshot({ path: testInfo.outputPath("registered-tile-1280.png") });

    await page.setViewportSize({ width: 390, height: 844 });
    await registeredTile.scrollIntoViewIfNeeded();
    await expect(registeredWrap.locator('[role="img"][aria-label="Registered in the collection"]')).toBeVisible();

    const tile = await registeredWrap.evaluate((element) => {
      const tileButton = element.querySelector(".deck-tile")!;
      const title = element.querySelector(".deck-tile-title")!;
      const icon = element.querySelector(".deck-box-menu__registered svg")!;
      const trigger = element.querySelector(".deck-box-menu__trigger")!;
      const titleStyle = getComputedStyle(title);
      const triggerStyle = getComputedStyle(trigger);
      const titleRect = title.getBoundingClientRect();
      const iconRect = icon.getBoundingClientRect();
      const triggerRect = trigger.getBoundingClientRect();
      const tileRect = tileButton.getBoundingClientRect();
      return {
        titleSize: titleStyle.fontSize,
        titleLineHeight: Number.parseFloat(titleStyle.lineHeight),
        titleHeight: titleRect.height,
        titleTextOverflow: titleStyle.textOverflow,
        titleWhiteSpace: titleStyle.whiteSpace,
        titleClientWidth: title.clientWidth,
        titleScrollWidth: title.scrollWidth,
        tileWidth: tileRect.width,
        triggerBorderWidth: triggerStyle.borderTopWidth,
        triggerBackground: triggerStyle.backgroundColor,
        triggerWeight: Number.parseInt(triggerStyle.fontWeight, 10),
        triggerLeft: triggerRect.left,
        triggerBottom: triggerRect.bottom,
        iconLeft: iconRect.left,
        iconTop: iconRect.top,
        iconStrokeWidth: getComputedStyle(icon).strokeWidth,
      };
    });
    // The whole title wraps over multiple lines instead of truncating; 1.02rem is about 2pt below the old size.
    expect(tile.titleTextOverflow).not.toBe("ellipsis");
    expect(tile.titleWhiteSpace).toBe("normal");
    expect(tile.titleHeight).toBeGreaterThan(tile.titleLineHeight * 1.5);
    expect(tile.titleScrollWidth).toBeLessThanOrEqual(tile.titleClientWidth + 1);
    expect(Number.parseFloat(tile.titleSize)).toBeLessThanOrEqual(17);
    expect(tile.tileWidth).toBeLessThanOrEqual(390);
    // The dots sit at heading weight and stay borderless so more art shows.
    expect(tile.triggerWeight).toBe(600);
    expect(tile.triggerBorderWidth).toBe("0px");
    expect(tile.triggerBackground).toBe("rgba(0, 0, 0, 0)");
    // The registered badge sits directly under the trigger, not in the title line.
    expect(Math.abs(tile.iconLeft - (tile.triggerLeft + 8))).toBeLessThan(5);
    expect(tile.iconTop).toBeGreaterThan(tile.triggerBottom - 1);
    expect(tile.iconStrokeWidth).toBe("1.75px");
    await page.screenshot({ path: testInfo.outputPath("registered-tile-390.png") });
  } finally {
    for (const { deckId, versionId } of created) {
      await page.request.delete(`/api/decks/${deckId}`, { headers, data: { expectedActiveVersionId: versionId } });
    }
  }
});
