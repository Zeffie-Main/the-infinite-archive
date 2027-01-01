import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

test("Cards and Collection mirror shared formatting across both views @mobile", async ({ page }, testInfo) => {
  const directory = await (await page.request.get("/api/cards/directory?limit=1")).json();
  const cards = Array.from({ length: 12 }, (_, index) => ({
    ...directory.cards[0],
    oracleId: `42000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
    printingId: `43000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
    canonicalName: `Mirror fixture ${index}`,
    imageUri: "https://cards.scryfall.io/small/fixture.jpg",
  }));
  await page.route("**/api/images/**", (route) =>
    route.fulfill({
      contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="420"><rect width="300" height="420" fill="#244236"/></svg>',
    }),
  );
  await page.route("**/api/cards/directory?**", (route) =>
    route.fulfill({
      json: { ...directory, cards, totalCards: 12, offset: 0, limit: 60 },
    }),
  );
  await page.route(/\/api\/collection\?/, (route) =>
    route.fulfill({
      json: {
        sourceNamespace: "primary-collection",
        activeSnapshotId: "80000000-0000-4000-8000-000000000001",
        previousSnapshotId: null,
        sourceKind: "manual",
        totalLots: 12,
        totalQuantity: 24,
        matchingLots: 12,
        matchingQuantity: 24,
        offset: 0,
        limit: 60,
        currentValue: { state: "unknown", reason: "no-known-prices", pricedLots: 0, pricedQuantity: 0 },
        items: cards.map((card, index) => ({
          ...card,
          lotId: `44000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
          cardName: card.canonicalName,
          quantity: 2,
          condition: "near_mint",
          finish: "nonfoil",
          sourceKind: "manual",
          sourceNamespace: "primary-collection",
          comparisonPrice: { state: "missing" },
        })),
      },
    }),
  );
  await page.goto("/#cards");
  const measureShared = async (surface: string) =>
    page.locator(surface).evaluate((root) => {
      const style = (selector: string, properties: string[]) => {
        const element = root.querySelector(selector)!;
        const computed = getComputedStyle(element);
        return Object.fromEntries(properties.map((property) => [property, computed.getPropertyValue(property)]));
      };
      return {
        grid: style(".browse-grid", ["grid-template-columns", "gap"]),
        tile: style(".browse-tile", ["padding", "border", "border-radius", "background-color"]),
        image: style(".browse-tile-image", ["width", "height", "border-radius"]),
        title: style(".browse-tile-copy h3", ["font-size", "line-height"]),
        overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
      };
    });
  const widths = testInfo.project.name === "chromium-desktop" ? [1280, 760, 735, 720, 710, 703, 654] : [390, 360, 320];
  for (const width of widths) {
    await page.setViewportSize({ width, height: 844 });
    for (const view of ["Grid", "List"]) {
      await page.getByRole("link", { name: "Cards", exact: true }).click();
      const cardsSurface = page.locator(".cards-screen");
      await expect(cardsSurface.locator(".browse-tile")).toHaveCount(12);
      await cardsSurface
        .getByRole("group", { name: "Card directory view options", exact: true })
        .getByRole("button", { name: view, exact: true })
        .click();
      await expect(cardsSurface.locator(".cards-search-row")).toBeVisible();
      await expect(cardsSurface.locator(".card-directory-toolbar")).toBeVisible();
      const cardStyles = await measureShared(".cards-screen");
      await expect(cardsSurface.locator(".file-picker, .collection-heading-summary")).toHaveCount(0);
      await expect(cardsSurface.locator(".browse-tile-image").first()).toHaveAccessibleName(
        "Open Mirror fixture 0 card details",
      );
      await page.getByRole("link", { name: "Collections", exact: true }).click();
      await expect(cardsSurface).toBeHidden();
      // Collection now lands on the overview. Open Main explicitly, then measure
      // only that visible detail so any retained hidden
      // screen cannot leak into the parity comparison.
      await expect(page.locator(".collection-overview")).toBeVisible();
      await page.getByRole("link", { name: "Main collection", exact: true }).click();
      const collection = page.locator(".collection-page:not(.collection-overview):visible");
      await expect(collection.locator(".browse-tile")).toHaveCount(12);
      await collection
        .getByRole("group", { name: "Collection view options", exact: true })
        .getByRole("button", { name: view, exact: true })
        .click();
      const collectionStyles = await measureShared(".collection-page:not(.collection-overview):visible");
      expect(collectionStyles).toEqual(cardStyles);
      const back = (await collection.getByRole("button", { name: "Back to collections", exact: true }).boundingBox())!;
      expect(cardStyles.overflow).toBe(false);
      if (view === "Grid") {
        // Export is out of the bar; Cards has none and Collection keeps it in the binder menu.
        await expect(cardsSurface.locator(".collection-export-action")).toHaveCount(0);
        await expect(collection.locator(".collection-search-panel .collection-export-action")).toHaveCount(0);
        const box = async (root: typeof collection, selector: string) =>
          (await root.locator(selector).first().boundingBox())!;
        const search = await box(collection, ".collection-search-panel .search-field");
        const backBox = await box(collection, ".collection-search-panel .back-to-directory");
        const filters = await box(collection, ".collection-search-panel .search-filters-button");
        // The search box keeps a usable minimum width at the narrow layout.
        expect(search.width).toBeGreaterThanOrEqual(150);
        // Narrow screens put the search box on its own row under the arrow and Filters.
        if (width <= 654) {
          expect(search.y).toBeGreaterThanOrEqual(backBox.y + backBox.height);
          expect(search.y).toBeGreaterThanOrEqual(filters.y + filters.height);
        } else {
          expect(backBox.x + backBox.width).toBeLessThanOrEqual(search.x + 1);
          expect(filters.x).toBeGreaterThanOrEqual(search.x + search.width);
        }
        await page.evaluate(() => window.scrollTo(0, 0));
        await page.screenshot({ path: `.local/qa/collection-search-${width}.png` });
      }
      await expect(collection.locator(".file-picker, .collection-import-panel")).toHaveCount(0);
      await expect(collection.locator(".collection-heading-summary, .collection-metrics--current")).toHaveCount(0);
      await expect(collection.locator(".collection-quantity").first()).toHaveText("×2");
      if (view === "Grid" && width === widths[0]) {
        await page.evaluate(() => window.scrollTo(0, 0));
        await page.screenshot({ path: `.local/collection-mirror-${testInfo.project.name}.png` });
        await page.getByRole("link", { name: "Cards", exact: true }).click();
        await expect(cardsSurface).toBeVisible();
        await page.evaluate(() => window.scrollTo(0, 0));
        await page.screenshot({ path: `.local/cards-mirror-${testInfo.project.name}.png` });
      }
    }
  }
});

test("Cards auto-loads full rows on scroll, retries a failed batch and shows all 320 cards once @mobile", async ({
  page,
}) => {
  const fixture = await (await page.request.get("/api/cards/directory?limit=1")).json();
  const cards = Array.from({ length: 320 }, (_, index) => ({
    ...fixture.cards[0],
    oracleId: `40000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
    printingId: `41000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
    canonicalName: `Page fixture ${String(index).padStart(3, "0")}`,
    matchedName: `Page fixture ${String(index).padStart(3, "0")}`,
    imageUri: null,
  }));
  const requests: { offset: number; limit: number; failed: boolean }[] = [];
  let failOffset: number | null = null;
  await page.route("**/api/cards/directory?**", async (route) => {
    const params = new URL(route.request().url()).searchParams;
    const offset = Number(params.get("offset") ?? 0);
    const limit = Number(params.get("limit") ?? 60);
    const failed = failOffset === offset;
    requests.push({ offset, limit, failed });
    if (failed) {
      failOffset = null;
      await route.fulfill({ status: 500, json: { error: "Directory batch failed." } });
      return;
    }
    const query = params.get("q")?.toLowerCase() ?? "";
    const matching = cards.filter((card) => card.canonicalName.toLowerCase().includes(query));
    await route.fulfill({
      json: { ...fixture, offset, limit, totalCards: matching.length, cards: matching.slice(offset, offset + limit) },
    });
  });
  const isDirectory = (response: import("@playwright/test").Response, offset: number, status: number) => {
    const url = new URL(response.url());
    return (
      url.pathname === "/api/cards/directory" &&
      Number(url.searchParams.get("offset") ?? 0) === offset &&
      response.status() === status
    );
  };
  await page.addInitScript(() => {
    const counts: number[] = [];
    (window as unknown as { __rowCounts: number[] }).__rowCounts = counts;
    const record = () => {
      const count = document.querySelectorAll(".card-directory-option").length;
      if (counts[counts.length - 1] !== count) counts.push(count);
    };
    new MutationObserver(record).observe(document, { childList: true, subtree: true });
  });
  for (const viewport of [
    { width: 1920, height: 1080 },
    { width: 1280, height: 800 },
  ]) {
    requests.length = 0;
    failOffset = null;
    await page.setViewportSize(viewport);
    await page.goto("about:blank");
    const first = page.waitForResponse((response) => isDirectory(response, 0, 200));
    await page.goto("/#cards");
    await first;
    const directory = page.locator(".card-directory");
    const grid = directory.locator(".card-directory-grid");
    const rows = directory.locator(".card-directory-option");
    await expect(rows.first()).toBeVisible();
    await expect(directory.locator(".show-more")).toContainText("Load more results");
    const columns = await grid.evaluate(
      (element) => getComputedStyle(element).gridTemplateColumns.split(/\s+/).filter(Boolean).length,
    );
    expect(columns).toBeGreaterThan(1);
    const initialCount = await rows.count();
    expect(initialCount).toBeGreaterThan(0);
    expect(initialCount % columns).toBe(0);
    const dimensions = await page.evaluate(() => ({
      width: document.documentElement.clientWidth,
      scrollWidth: document.documentElement.scrollWidth,
    }));
    expect(dimensions.scrollWidth).toBeLessThanOrEqual(dimensions.width);
    const nextOffset = () => {
      const done = requests.filter((request) => !request.failed).map((request) => request.offset);
      return Math.max(...done) + 60;
    };
    const scrollNearBottom = () =>
      page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight - window.innerHeight - 80));
    const autoOffset = nextOffset();
    const failedOffset = autoOffset + 60;
    failOffset = failedOffset;
    const firstAuto = page.waitForResponse((response) => isDirectory(response, autoOffset, 200));
    const failedBatch = page.waitForResponse((response) => isDirectory(response, failedOffset, 500));
    await scrollNearBottom();
    await firstAuto;
    await expect.poll(async () => rows.count()).toBeGreaterThan(initialCount);
    const afterAuto = await rows.count();
    expect(afterAuto % columns).toBe(0);
    await scrollNearBottom();
    await failedBatch;
    const retry = directory.getByRole("button", { name: /Try again/ });
    await expect(retry).toBeVisible();
    await expect(retry).toContainText(/of 320 shown/);
    await page.waitForTimeout(300);
    expect(requests.filter((request) => request.offset === failedOffset)).toHaveLength(1);
    const retried = page.waitForResponse((response) => isDirectory(response, failedOffset, 200));
    await retry.click();
    await retried;
    await expect.poll(async () => rows.count()).toBeGreaterThan(afterAuto);
    while ((await rows.count()) < 320) {
      const count = await rows.count();
      await scrollNearBottom();
      await expect.poll(async () => rows.count(), { timeout: 15000 }).toBeGreaterThan(count);
    }
    await expect(rows).toHaveCount(320);
    await expect
      .poll(() => page.evaluate(() => (window as unknown as { __rowCounts: number[] }).__rowCounts.includes(320)))
      .toBe(true);
    const counts = await page.evaluate(() => (window as unknown as { __rowCounts: number[] }).__rowCounts);
    expect(counts.filter((count) => count > 0).length).toBeGreaterThan(1);
    for (const count of counts) {
      if (count > 0 && count < 320) expect(count % columns).toBe(0);
    }
    const names = await rows.evaluateAll((elements) =>
      elements.map((element) => element.querySelector("h3")?.textContent?.trim() ?? ""),
    );
    expect(names).toEqual(cards.map((card) => card.canonicalName));
    expect(new Set(names).size).toBe(320);
    const successes = requests.filter((request) => !request.failed).map((request) => request.offset);
    expect(successes).toEqual([0, 60, 120, 180, 240, 300]);
    expect(new Set(successes).size).toBe(successes.length);
    expect(requests.filter((request) => request.failed).map((request) => request.offset)).toEqual([failedOffset]);
    expect(requests.filter((request) => request.offset === failedOffset)).toHaveLength(2);
    expect(requests.every((request) => request.limit === 60)).toBe(true);
    const finalDimensions = await page.evaluate(() => ({
      width: document.documentElement.clientWidth,
      scrollWidth: document.documentElement.scrollWidth,
    }));
    expect(finalDimensions.scrollWidth).toBeLessThanOrEqual(finalDimensions.width);
  }
});

test("Cards narrow search and sort controls fit without clipping and keep keyboard actions @mobile", async ({
  page,
}) => {
  for (const width of [320, 390, 1280]) {
    await page.setViewportSize({ width, height: 844 });
    await page.goto("/#cards");
    const search = page.getByRole("searchbox", { name: "Card name", exact: true });
    await search.fill("No matching fixture");
    await expect(search).toBeFocused();
    await search.press("Enter");
    await expect(page.getByText("No card names contain “No matching fixture”.")).toBeVisible();
    const dimensions = await page.locator(".cards-screen").evaluate((screen) => {
      const roots = [screen.querySelector(".search-panel")!, screen.querySelector(".card-directory-toolbar")!];
      return {
        viewport: innerWidth,
        scrollWidth: document.documentElement.scrollWidth,
        controls: roots
          .flatMap((root) => Array.from(root.querySelectorAll("input, button, select")))
          // Phone layouts have fixed columns and no Card size slider (#409).
          .filter((element) => innerWidth >= 768 || !element.matches(".card-size-slider input"))
          // The closed Search options box.
          .filter((element) => !element.closest("[hidden]"))
          .map((element) => {
            const bounds = element.getBoundingClientRect();
            return { left: bounds.left, right: bounds.right, width: bounds.width };
          }),
      };
    });
    expect(dimensions.scrollWidth).toBeLessThanOrEqual(dimensions.viewport);
    for (const bounds of dimensions.controls) {
      expect(bounds.left).toBeGreaterThanOrEqual(0);
      expect(bounds.right).toBeLessThanOrEqual(dimensions.viewport);
      expect(bounds.width).toBeGreaterThan(0);
    }
    const sort = page.locator(".card-directory-toolbar").getByLabel("Sort by");
    await sort.focus();
    await expect(sort).toBeFocused();
    await sort.selectOption("rarity");
    await expect(sort).toHaveValue("rarity");
    await page.getByRole("button", { name: "Clear card search", exact: true }).click();
    await expect(search).toHaveValue("");
  }
});

test("Binder tile metadata passes color contrast in every view at 1280", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const directory = await (await page.request.get("/api/cards/directory?limit=1")).json();
  const template = directory.cards[0];
  const binderId = "71000000-0000-4000-8000-000000000001";
  const items = Array.from({ length: 6 }, (_, index) => {
    const printingId = `72000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
    const allUnknown = index === 3;
    return {
      ...template,
      lotId: `73000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
      oracleId: template.oracleId,
      printingId: index === 4 ? "72000000-0000-4000-8000-000000000099" : printingId,
      cardName: index === 2 ? "The Everlasting Fixture of Very Long Card Names" : `Contrast fixture ${index}`,
      setCode: "TST",
      setName: "Test Fixture Set",
      collectorNumber: allUnknown ? undefined : String(index + 1).padStart(3, "0"),
      finish: allUnknown ? undefined : index === 1 ? "foil" : "nonfoil",
      condition: "near_mint",
      language: allUnknown ? undefined : "en",
      quantity: 1,
      imageUri: "https://cards.scryfall.io/small/fixture.jpg",
      imageFace: 0,
      imageSize: "small",
      comparisonPrice: { state: "missing" },
    };
  });
  const cardSvg =
    '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="420"><rect width="300" height="420" fill="#244236"/></svg>';
  await page.route("**/api/images/**", (route) => {
    if (route.request().url().includes("000000000099")) {
      return route.fulfill({ status: 404, contentType: "text/plain", body: "missing" });
    }
    return route.fulfill({ contentType: "image/svg+xml", body: cardSvg });
  });
  await page.route("**/fixture.jpg", (route) => route.fulfill({ contentType: "image/svg+xml", body: cardSvg }));
  await page.route(new RegExp(`/api/collection/named/collections/${binderId}(\\?.*)?$`), (route) =>
    route.fulfill({
      json: {
        collectionId: binderId,
        displayName: "Contrast binder",
        accentColor: null,
        coverImage: null,
        activeSnapshotId: "74000000-0000-4000-8000-000000000001",
        previousSnapshotId: null,
        sourceKind: "manual",
        kind: "manual",
        totalLots: items.length,
        totalQuantity: items.length,
        matchingLots: items.length,
        matchingQuantity: items.length,
        offset: 0,
        limit: 60,
        currentValue: { state: "unknown", reason: "no-known-prices", pricedLots: 0, pricedQuantity: 0 },
        items,
      },
    }),
  );
  await page.route(new RegExp(`/api/collection/named/collections/${binderId}/sets`), (route) =>
    route.fulfill({ json: { sets: [], totalSets: 0 } }),
  );
  await page.route(/\/api\/collection\/named(\?.*)?$/, (route) =>
    route.fulfill({ json: { collections: [], total: 0, totalLots: 0, totalQuantity: 0 } }),
  );
  await page.goto(`/#collection/named/${binderId}`);
  const collection = page.locator(".collection-page:not(.collection-overview):visible");
  await expect(collection.locator(".collection-card")).toHaveCount(items.length);
  await expect
    .poll(() =>
      collection
        .locator(".collection-card img")
        .first()
        .evaluate((image) => (image as HTMLImageElement).complete && (image as HTMLImageElement).naturalWidth > 0),
    )
    .toBe(true);
  await expect(collection.locator('[title="Picture not downloaded yet"]')).toBeVisible();
  for (const [view, label] of [
    ["grid", "Grid"],
    ["list", "List"],
  ] as const) {
    await collection
      .getByRole("group", { name: "Collection view options", exact: true })
      .getByRole("button", { name: label, exact: true })
      .click();
    await expect(collection.locator(`.collection-card--${view}`)).toHaveCount(items.length);
    await expect(collection.locator('[title="Picture not downloaded yet"]')).toBeVisible();
    if (view !== "list") {
      const unknown = collection.locator(".collection-card", { hasText: "Number unknown" });
      await expect(unknown).toHaveCount(1);
      await expect(unknown).toContainText("Number unknown · Finish unknown · Language unknown · Near mint");
    }
    await collection.locator(".collection-card").first().hover();
    const accessibility = await new AxeBuilder({ page })
      .include(".collection-page .collection-card")
      .withRules(["color-contrast"])
      .analyze();
    expect(accessibility.violations).toEqual([]);
  }
});

test("Cards never keeps the previous sort's rows after an interrupted sort change", async ({ page }) => {
  const fixture = await (await page.request.get("/api/cards/directory?limit=1")).json();
  const rows = (prefix: string) =>
    Array.from({ length: 3 }, (_, index) => ({
      ...fixture.cards[0],
      oracleId: `40000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
      printingId: `41000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
      canonicalName: `${prefix} ${index}`,
      matchedName: `${prefix} ${index}`,
      imageUri: null,
    }));
  let releaseRarity!: () => void;
  const rarityGate = new Promise<void>((resolve) => {
    releaseRarity = resolve;
  });
  await page.route("**/api/cards/directory?**", async (route) => {
    const params = new URL(route.request().url()).searchParams;
    const sort = params.get("sort");
    if (sort === "rarity") await rarityGate;
    const cards = rows(sort === "rarity" ? "Rarity row" : "Name row");
    await route
      .fulfill({ json: { ...fixture, offset: 0, limit: 60, totalCards: cards.length, cards } })
      .catch(() => {});
  });
  try {
    await page.goto("/#cards");
    const options = page.locator(".card-directory .card-directory-option");
    await expect(options).toHaveCount(3);
    await expect(options.first()).toContainText("Name row");
    await page.getByLabel("Sort by").first().selectOption("rarity");
    // Editing the search box aborts the pending sort request; clearing it reruns the same params.
    const search = page
      .getByRole("combobox", { name: /search/i })
      .or(page.getByRole("searchbox"))
      .first();
    await search.fill("ab");
    await search.fill("");
    await expect(page.getByLabel("Sort by").first()).toHaveValue("rarity");
    await expect(page.locator(".card-directory .card-directory-option", { hasText: "Name row" })).toHaveCount(0);
  } finally {
    releaseRarity();
  }
});

test("a long saved filter name stays inside the Filters panel", async ({ page }) => {
  await page.goto("/#cards");
  await page.getByRole("button", { name: "Filters", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Filters" });
  const width = () => dialog.locator(".filter-panel").evaluate((panel) => panel.scrollWidth - panel.clientWidth);
  const before = await width();
  await dialog.getByRole("button", { name: "Saved filters", exact: true }).click();
  await dialog.getByLabel("Save this combination", { exact: true }).fill("Long name ".repeat(30) + "x".repeat(200));
  await dialog.getByRole("button", { name: "Save filter combination", exact: true }).click();
  await expect(dialog.getByLabel("Use a saved combination", { exact: true })).toHaveValue(/^Long name/);
  expect(await width()).toBe(before);
  for (const name of ["Apply saved filter combination", "Delete saved filter combination"]) {
    const button = await dialog.getByRole("button", { name, exact: true }).boundingBox();
    const panel = await dialog.locator(".filter-panel").boundingBox();
    expect(button!.x + button!.width).toBeLessThanOrEqual(panel!.x + panel!.width);
  }
});
