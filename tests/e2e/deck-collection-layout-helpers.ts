import { randomUUID } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, type TestInfo } from "@playwright/test";
import { openDeckRows, openEditableList } from "./deck-actions-helpers.js";

const origin = "http://127.0.0.1:4311";

type SeedEntry = {
  entryId?: string;
  name: string;
  quantity: number;
  board: "commander" | "mainboard";
  oracleId: string;
  printingId: string;
};

async function seedDeck(page: Page, title: string, entries: SeedEntry[]) {
  const health = await (await page.request.get("/api/health")).json();
  const headers = { Origin: origin, "x-mtg-tool-write-token": health.writeToken };
  const created = await page.request.post("/api/decks", { headers, data: { title } });
  expect(created.ok(), await created.text()).toBe(true);
  const saved = await created.json();
  const document = {
    ...saved.document,
    version: {
      ...saved.document.version,
      entries: entries.map((entry) => ({
        entryId: entry.entryId ?? randomUUID(),
        name: entry.name,
        board: entry.board,
        quantity: entry.quantity,
        identity: { state: "known", oracleId: entry.oracleId },
        printing: { state: "printing", printingId: entry.printingId, finish: { state: "exact", value: "nonfoil" } },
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

const oracleId = "10000000-0000-4000-8000-000000000001";
const printingId = "20000000-0000-4000-8000-000000000001";

function collectionDeckEntry(index: number): SeedEntry {
  // A partial "2/4" pill needs mocked collection locations and buildability data;
  // the isolated fixture reports locations unavailable, so that state is named in
  // the PR instead of built here. Three-digit counts and a long name are cheap.
  const quantities = [1, 10, 11, 100, 2];
  const longThreeDigit = index === 5;
  return {
    name: longThreeDigit
      ? "A very long collection row name that must not push the count out of the row"
      : `Collection row ${String(index).padStart(2, "0")}`,
    quantity: longThreeDigit ? 100 : quantities[index % quantities.length]!,
    board: "mainboard",
    oracleId,
    printingId,
  };
}

type RowBox = {
  quantity: string;
  row: { x: number; right: number };
  entry: { x: number; right: number } | null;
  pill: { x: number; right: number } | null;
  quantityBox: { x: number; right: number } | null;
};

async function collectionRowBoxes(page: Page) {
  return page.evaluate(() =>
    [...document.querySelectorAll(".deck-entry-row")].flatMap((row) => {
      const entry = row.querySelector(".deck-collection-entry");
      if (!entry) return [];
      const quantity = row.querySelector<HTMLElement>(".deck-entry-quantity");
      const pill = row.querySelector(".deck-collection-pill");
      const rect = (element: Element) => {
        const box = element.getBoundingClientRect();
        return { x: box.x, right: box.right };
      };
      return [
        {
          quantity: quantity?.textContent?.trim() ?? "",
          row: rect(row),
          entry: rect(entry),
          pill: pill ? rect(pill) : null,
          quantityBox: quantity ? rect(quantity) : null,
        },
      ];
    }),
  );
}

function expectRowsInsideTheRow(rows: RowBox[], barRight: number) {
  expect(rows.length).toBeGreaterThan(0);
  for (const row of rows) {
    if (row.entry) expect(row.entry.right).toBeLessThanOrEqual(row.row.right + 1);
    if (row.quantityBox) {
      // Flush with the row and bar edge, not merely inside them.
      expect(Math.abs(row.quantityBox.right - row.row.right)).toBeLessThanOrEqual(1);
      expect(Math.abs(row.quantityBox.right - barRight)).toBeLessThanOrEqual(1);
    }
  }
  const one = rows.find((row) => row.quantity === "1");
  const ten = rows.find((row) => row.quantity === "10");
  expect(one).toBeDefined();
  expect(ten).toBeDefined();
  expect(Math.abs(one!.pill!.x - ten!.pill!.x)).toBeLessThanOrEqual(1);
}

type TopBoxes = {
  wrapper: { x: number; right: number; top: number; bottom: number; width: number; height: number };
  collection: { x: number; right: number; top: number; bottom: number };
  stats: { x: number; right: number; top: number; bottom: number };
  bar: { x: number; right: number; top: number; bottom: number };
  content: { x: number; right: number; width: number };
  topbar: number;
};

function readTopBoxes(page: Page): Promise<TopBoxes> {
  return page.evaluate(() => {
    const box = (selector: string) => {
      const rect = document.querySelector(selector)!.getBoundingClientRect();
      return { x: rect.x, right: rect.right, top: rect.top, bottom: rect.bottom };
    };
    const wrapper = document.querySelector(".deck-top-panels")!.getBoundingClientRect();
    const content = document.querySelector(".deck-content")!.getBoundingClientRect();
    return {
      wrapper: { ...box(".deck-top-panels"), width: wrapper.width, height: wrapper.height },
      collection: box(".deck-collection-panel"),
      stats: box(".deck-stats-pinned"),
      bar: box(".deck-construction-controls"),
      content: { ...box(".deck-content"), width: content.width },
      topbar: document.querySelector(".topbar")!.getBoundingClientRect().height,
    };
  });
}

async function checkBothTopPanels(page: Page) {
  const trigger = page.locator(".deck-construction-controls").getByRole("button", { name: "Deck stats", exact: true });
  await expect(trigger).toBeVisible();
  await trigger.click();
  await expect(page.locator(".deck-stats-pinned")).toBeVisible();
  await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
  const both = await readTopBoxes(page);
  expect(Math.abs(both.collection.top - both.stats.top)).toBeLessThanOrEqual(2);
  expect(both.collection.right).toBeLessThanOrEqual(both.stats.x);
  expect(Math.max(both.collection.bottom, both.stats.bottom)).toBeLessThanOrEqual(both.bar.top + 1);
  expect(both.wrapper.width).toBeLessThanOrEqual(both.content.width + 1);
  expect(both.collection.x).toBeGreaterThanOrEqual(both.wrapper.x - 1);
  expect(both.stats.right).toBeLessThanOrEqual(both.wrapper.right + 1);
  // 40dvh at 800 px tall is 320 px.
  expect(both.wrapper.height).toBeLessThanOrEqual(320);
  const register = page.locator(".deck-collection-panel > .primary-button");
  await expect(register).toBeVisible();
  if (await register.isEnabled()) {
    await register.focus();
    await expect(register).toBeFocused();
  }

  // Both boxes pin together, with the search bar directly beneath them.
  await page.evaluate(() => window.scrollTo({ top: 900, behavior: "instant" }));
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
  await expect
    .poll(async () => {
      const pinned = await readTopBoxes(page);
      return Math.abs(pinned.wrapper.top - pinned.topbar) + Math.abs(pinned.bar.top - pinned.wrapper.bottom);
    })
    .toBeLessThanOrEqual(2);
  const pinned = await readTopBoxes(page);
  expect(pinned.wrapper.height).toBeLessThanOrEqual(320);
  const covered = await page.evaluate(() => {
    const check = (selector: string) => {
      const container = document.querySelector(selector)!;
      const rect = container.getBoundingClientRect();
      return [0.1, 0.5, 0.9].every((fraction) => {
        const y = rect.top + rect.height * fraction;
        if (y <= 0 || y >= window.innerHeight) return true;
        const topmost = document.elementFromPoint(Math.max(4, rect.x + 6), y);
        return Boolean(topmost && container.contains(topmost));
      });
    };
    return { wrapper: check(".deck-top-panels"), bar: check(".deck-construction-controls") };
  });
  expect(covered).toEqual({ wrapper: true, bar: true });
  await trigger.click();
  await expect(page.locator(".deck-stats-pinned")).toHaveCount(0);
}

async function checkStackedTopPanels(page: Page) {
  const trigger = page.locator(".deck-construction-controls").getByRole("button", { name: "Deck stats", exact: true });
  await expect(trigger).toBeVisible();
  await trigger.click();
  await expect(page.locator(".deck-stats-pinned")).toBeVisible();
  const stacked = await readTopBoxes(page);
  // Phone width stacks the two boxes instead of shrinking them side by side.
  expect(stacked.stats.top).toBeGreaterThanOrEqual(stacked.collection.bottom - 1);
  await trigger.click();
  await expect(page.locator(".deck-stats-pinned")).toHaveCount(0);
}

export async function checkCollectionLayout(page: Page, testInfo: TestInfo) {
  testInfo.setTimeout(120000);
  const deckId = await seedDeck(page, `Collection layout ${testInfo.project.name} ${Date.now().toString(36)}`, [
    { name: "Commander row", quantity: 1, board: "commander", oracleId, printingId },
    ...Array.from({ length: 34 }, (_, index) => collectionDeckEntry(index)),
  ]);
  // Registration is supported here so the compact box keeps a real Register control.
  await page.route(`**/api/decks/${deckId}/registered`, (route) =>
    route.fulfill({ json: { state: "available", registration: null } }),
  );
  for (const width of [1888, 1824, 1280, 600, 412, 390]) {
    await page.setViewportSize({ width, height: width === 1280 ? 800 : width > 760 ? 900 : 844 });
    await page.goto(`/#decks/${deckId}`);
    await expect(page.locator(".deck-content")).toBeVisible();
    // The flush checks measure the full-width List rows. Build's Columns view
    // shows cards, where the count sits inside the card instead of at the bar edge.
    await openDeckRows(page);
    await expect(page.getByRole("button", { name: "List", exact: true })).toHaveAttribute("aria-pressed", "true");
    const toggle = page.getByRole("button", { name: "Collection", exact: true });
    // A deck load can reset Collection mode after it was toggled.
    await expect(async () => {
      if ((await toggle.getAttribute("aria-pressed")) !== "true") await toggle.click();
      await expect(toggle).toHaveAttribute("aria-pressed", "true");
    }).toPass({ timeout: 10_000 });
    const panel = page.locator("#deck-collection-panel");
    await expect(panel).toBeVisible({ timeout: 15_000 });
    const resting = await page.evaluate(() => {
      const box = (selector: string) => {
        const rect = document.querySelector(selector)!.getBoundingClientRect();
        return { x: rect.x, right: rect.right, top: rect.top, bottom: rect.bottom };
      };
      return { card: box(".deck-collection-panel"), bar: box(".deck-construction-controls") };
    });
    // One open box is a centred card entirely above the search bar.
    expect(
      Math.abs((resting.card.x + resting.card.right) / 2 - (resting.bar.x + resting.bar.right) / 2),
    ).toBeLessThanOrEqual(2);
    expect(resting.card.bottom).toBeLessThanOrEqual(resting.bar.top + 1);
    // A little room between the box and the search bar (#516).
    expect(resting.bar.top - resting.card.bottom).toBeGreaterThanOrEqual(6);
    // Centred as a capped card, not a full-width band (review of #512).
    const rem = await page.evaluate(() => Number.parseFloat(getComputedStyle(document.documentElement).fontSize));
    expect(resting.card.right - resting.card.x).toBeLessThanOrEqual(44 * rem + 1);
    await page.evaluate(() => {
      const row = document.querySelectorAll(".deck-entry-row")[2];
      row?.scrollIntoView({ block: "center", behavior: "instant" });
    });
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0);

    const geometry = await page.evaluate(() => {
      const box = (selector: string) => {
        const element = document.querySelector(selector)!;
        const rect = element.getBoundingClientRect();
        return { x: rect.x, right: rect.right, top: rect.top, bottom: rect.bottom };
      };
      return {
        topbar: document.querySelector(".topbar")!.getBoundingClientRect().height,
        wrapper: box(".deck-top-panels"),
        bar: box(".deck-construction-controls"),
        card: box(".deck-collection-panel"),
      };
    });
    // The card is centred on the bar again, and the wrapper pins under the top bar
    // with the search bar pinned directly beneath it.
    expect(
      Math.abs((geometry.card.x + geometry.card.right) / 2 - (geometry.bar.x + geometry.bar.right) / 2),
    ).toBeLessThanOrEqual(2);
    expect(Math.abs(geometry.wrapper.top - geometry.topbar)).toBeLessThanOrEqual(1);
    expect(Math.abs(geometry.bar.top - geometry.wrapper.bottom)).toBeLessThanOrEqual(1);
    // Every point of the pinned stack shows the stack, never a deck row behind it.
    const coverage = await page.evaluate(() => {
      const covered = (selector: string) => {
        const container = document.querySelector(selector)!;
        const box = container.getBoundingClientRect();
        const x = Math.max(4, box.x + 6);
        return [0.1, 0.5, 0.9].every((fraction) => {
          const y = box.top + box.height * fraction;
          if (y <= 0 || y >= window.innerHeight) return true;
          const topmost = document.elementFromPoint(x, y);
          return Boolean(topmost && container.contains(topmost));
        });
      };
      return { wrapper: covered(".deck-top-panels"), bar: covered(".deck-construction-controls") };
    });
    expect(coverage).toEqual({ wrapper: true, bar: true });
    if (width > 760) {
      const preview = page.locator(".deck-list-preview-anchor");
      await expect(preview).toBeVisible();
      const previewBox = (await preview.boundingBox())!;
      expect(previewBox.height).toBeGreaterThan(0);
      expect(previewBox.y).toBeGreaterThanOrEqual(geometry.bar.bottom);
    }
    if (width === 1280) {
      await checkBothTopPanels(page);
    }
    if (width === 390) {
      await checkStackedTopPanels(page);
    }

    const rows = await collectionRowBoxes(page);
    expectRowsInsideTheRow(rows, geometry.bar.right);

    if (width === 1888) {
      // Large-font variant: the same structure holds when rem-based pill text grows.
      await page.evaluate(() => {
        document.documentElement.style.fontSize = "24px";
      });
      await page.waitForTimeout(150);
      const largeRows = await collectionRowBoxes(page);
      expectRowsInsideTheRow(largeRows, geometry.bar.right);
      await page.evaluate(() => {
        document.documentElement.style.fontSize = "";
      });
    }

    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1),
    ).toBe(true);
  }
  // Build's Columns view paints each row as a card; its collection pill belongs
  // at the card's bottom-right, not floating over the card's top-left.
  await openEditableList(page);
  const columnsCard = page
    .locator(".deck-board--mainboard .deck-entry-row")
    .filter({ has: page.locator(".deck-collection-pill") })
    .first();
  await expect(columnsCard).toBeVisible();
  const cardOverlay = await columnsCard.evaluate((row) => {
    const overlay = row.querySelector<HTMLElement>(".deck-entry-right--collection");
    if (!overlay) return null;
    const rowBox = row.getBoundingClientRect();
    const box = overlay.getBoundingClientRect();
    return {
      display: getComputedStyle(overlay).display,
      rightGap: Math.abs(rowBox.right - box.right),
      bottomGap: Math.abs(rowBox.bottom - box.bottom),
      topGap: box.top - rowBox.top,
    };
  });
  expect(cardOverlay).not.toBeNull();
  expect(cardOverlay!.display).toBe("flex");
  expect(cardOverlay!.rightGap).toBeLessThanOrEqual(4.5);
  expect(cardOverlay!.bottomGap).toBeLessThanOrEqual(4.5);
  expect(cardOverlay!.topGap).toBeGreaterThan(44);
  await openDeckRows(page);

  expect(
    (await new AxeBuilder({ page }).include(".deck-content").analyze()).violations.filter(
      ({ impact }) => impact === "serious" || impact === "critical",
    ),
  ).toEqual([]);
}
